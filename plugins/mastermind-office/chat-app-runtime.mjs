import fs from 'node:fs'
import path from 'node:path'
import {execFileSync,fork} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {createHash,randomUUID} from 'node:crypto'
import {isEvidenceRoute} from './chat-app-http-evidence.mjs'
import {operatorConfig} from '../../operator-config.mjs'
import {PROCHAT_PUBLIC_SITE_PROFILE} from './chat-app-runtime-config.mjs'

const worker=fileURLToPath(new URL('./chat-app-runtime-worker.mjs',import.meta.url))
const commitPattern=/^[a-f0-9]{40}$/u
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const SAFE_ENV={PATH:'/usr/bin:/bin',HOME:'/var/empty',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',
 GIT_TERMINAL_PROMPT:'0',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1'}
const cli=(root,...args)=>execFileSync('/usr/bin/git',['--no-replace-objects','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
 '-c','protocol.allow=never','-C',root,...args],{env:SAFE_ENV,timeout:6000,maxBuffer:18*1024*1024})
const error=(code,message)=>Object.assign(Error(message),{details:{reasonCode:code}})
const remotePort='127.0.0.1'
const finalStatus=new Set(['failed','stopped','expired','exited','interrupted'])
const eligible=/\.(?:[cm]?js|json|html|css|txt|svg|md|wasm)$/iu
const prohibited=/(?:^|[-_.])(?:credentials?|secrets?|tokens?|passwords?|keypairs?)(?:[-_.]|$)|\.(?:pem|p12|pfx|key)$/iu
const relativeName=/^[a-zA-Z0-9][a-zA-Z0-9_./ @-]{0,299}$/u
const digest=bytes=>createHash('sha256').update(bytes).digest('hex')
const statBound=r=>{
 const s=fs.lstatSync(r.root)
 if(!s.isDirectory()||fs.realpathSync(r.root)!==r.root||s.uid!==process.getuid()||(s.mode&0o077)!==0||
    s.dev!==r.identity?.device||s.ino!==r.identity?.inode)throw error('candidate_identity_changed','The candidate working directory identity changed.')
}
function safeName(name){return relativeName.test(name)&&!name.split('/').some(x=>!x||x.startsWith('.')||x==='node_modules'||prohibited.test(x))}
function snapshot(r,candidateCommit,workspace){
 if(cli(r.root,'rev-parse','--show-toplevel').toString().trim()!==r.root||
    cli(r.root,'rev-parse','HEAD').toString().trim()!==candidateCommit||
    cli(r.root,'remote').toString().trim())throw error('candidate_revision_changed','Choose the current commit of an isolated candidate without a Git remote.')
 const list=cli(r.root,'ls-tree','-r','-z','-l',candidateCommit).toString('utf8').split('\0').filter(Boolean)
 if(list.length>20000)throw error('candidate_snapshot_large','The candidate tree exceeds the bounded runtime inspection limit.')
 const blobs=new Map()
 for(const row of list){
  const m=/^(100644|100755) blob ([a-f0-9]{40}) +([0-9]+)\t(.+)$/u.exec(row)
  if(!m||!safeName(m[4])||!eligible.test(m[4]))continue
  blobs.set(m[4],{sha:m[2],size:Number(m[3])})
 }
 function blob(row){const payload=cli(r.root,'cat-file','blob',row.sha);if(payload.length!==row.size)throw error('invalid_candidate_blob','A candidate artifact did not match its committed size.');return payload}
 const selectedManifest=blobs.get('package.json')
 if(!selectedManifest||selectedManifest.size>65536)throw error('candidate_manifest_missing','A bounded tracked package.json is required.')
 const pkg=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(blob(selectedManifest)))
 const script=pkg?.scripts?.start
 const entry=typeof script==='string'&&/^node (?:\.\/)?([a-zA-Z0-9][a-zA-Z0-9_./-]{0,219}\.(?:js|mjs|cjs))$/u.exec(script)?.[1]
 if(!entry||!safeName(entry)||!blobs.has(entry))throw error('app_start_unsupported',
  'Only an exact tracked "start": "node path/to/entry.mjs" is supported. npm hooks, framework commands, unverified Next standalone build output, databases and arbitrary commands are not run.')
 if(pkg.workspaces||pkg.scripts?.prestart||pkg.scripts?.poststart||['dependencies','optionalDependencies','peerDependencies'].some(k=>Object.keys(pkg[k]??{}).length))
  throw error('app_dependencies_unsupported','This preview requires a self-contained Node start with no dependency or lifecycle imports. Third-party dependencies and generated artifacts need separate verification.')
 if(blobs.size>384||[...blobs.values()].reduce((s,x)=>s+x.size,0)>12*1024*1024||[...blobs.values()].some(x=>x.size>2*1024*1024))
  throw error('candidate_snapshot_large','The self-contained preview exceeds the tracked snapshot size limit.')
 const manifest=[]
 for(const [name,row] of blobs){
  const f=path.join(workspace,name)
  fs.mkdirSync(path.dirname(f),{recursive:true,mode:0o700})
  const bytes=blob(row)
  fs.writeFileSync(f,bytes,{flag:'wx',mode:0o400})
  manifest.push([name,digest(bytes)])
 }
 return {entry,artifactDigest:digest(JSON.stringify(manifest))}
}
function trustedHomebrewRuntime(node){
 return /^\/opt\/homebrew\/Cellar\/(?:node|node@\d+)\/[^/]+\/bin\/node$/u.test(node)
}
function trustedOperatorRuntime(node){
 const base=path.join(operatorConfig().home,'.nvm','versions','node')+'/'
 return node.startsWith(base)&&/^v\d+\.\d+\.\d+\/bin\/node$/u.test(node.slice(base.length))
}
function runtimeBinding(choice){
 const node=choice?.runtime
 if(typeof node!=='string'||!path.isAbsolute(node)||!/^\d+\.\d+\.\d+$/u.test(choice.nodeVersion??'')||
    !/^\d+\.\d+\.\d+$/u.test(choice.npmVersion??'')||!/^[a-f0-9]{64}$/u.test(choice.runtimeVersion??''))
  throw error('candidate_runtime_unverified','Resolve a verified installed Node/npm selection for this candidate first.')
 const real=fs.realpathSync(node),stat=fs.statSync(real)
 if(real!==node||!stat.isFile()||![0,process.getuid()].includes(stat.uid)||(stat.mode&0o022)!==0||
    !(trustedHomebrewRuntime(real)||trustedOperatorRuntime(real)))
  throw error('candidate_runtime_unverified','The installed Node path is not a trusted canonical Office runtime.')
 const deps=execFileSync('/usr/bin/otool',['-L',real],{encoding:'utf8',env:SAFE_ENV,timeout:1800,maxBuffer:512*1024})
  .split('\n').slice(1).map(row=>/^\s+(\S+) \(/u.exec(row)?.[1]).filter(Boolean)
 if(deps.length===0||deps.some(f=>!f.startsWith('/System/Library/')&&!f.startsWith('/usr/lib/')))
  throw error('app_runtime_requires_self_contained_node','The selected Node runtime needs Homebrew or other external dylibs. Pin an installed self-contained NVM Node version before starting an isolated preview.')
 return {...choice,runtime:real,dev:stat.dev,ino:stat.ino,size:stat.size,mtime:stat.mtimeMs}
}
const binding=r=>[r.root,r.identity.device,r.identity.inode,r.candidate.parentId,r.candidate.baseCommit]
const same=(a,b)=>a.length===b.length&&a.every((x,i)=>x===b[i])
const checkArgs=(a,keys)=>{
 if(!a||typeof a!=='object'||Array.isArray(a)||Object.keys(a).length!==keys.length||
    keys.some(x=>!Object.hasOwn(a,x))||typeof a.sourceId!=='string'||!a.sourceId)
  throw error('app_runtime_arguments','Provide only the exact candidate source and commit or runtime receipt.')
}
export function createAppRuntimeTools({find,candidateParent,resolveRuntime,materializeStandalone,authorizeRuntimeProfile,ttlMs=90_000}={}){
 if(!Number.isInteger(ttlMs)||ttlMs<250||ttlMs>90_000)throw Error('Invalid internal preview TTL.')
 const jobs=new Map()
 const preparing=new Set()
 const view=j=>({
  runtimeId:j.runtimeId,sourceId:j.sourceId,candidateCommit:j.candidateCommit,status:j.status,
  startedAt:new Date(j.startedAt).toISOString(),expiresAt:j.expiresAt?new Date(j.expiresAt).toISOString():undefined,
  nodeVersion:j.nodeVersion,npmVersion:j.npmVersion,artifactDigest:j.artifactDigest,
  ...(j.framework?{framework:j.framework,buildRunId:j.buildRunId}:{}),
  ...(j.runtimeProfile?{runtimeProfile:j.runtimeProfile}:{}),
  ...(j.status==='ready'&&!j.framework?{host:remotePort,port:j.port,loopbackProxyVerified:true}:{}),
  ...(j.status==='ready'&&j.framework?{receiptHttpOnly:true}:{}),
  ...(j.reasonCode?{reasonCode:j.reasonCode}:{}),
  ...(j.exit!==undefined?{exitCode:j.exit}:{}),
  logs:{stdoutBytes:j.stdoutBytes??0,stderrBytes:j.stderrBytes??0,retainsContent:false},
  ...(j.finishedAt?{finishedAt:new Date(j.finishedAt).toISOString()}:{}),
  writesCandidate:false,exposesCredentials:false,database:false,
 })
 const source=sourceId=>{
  const r=find(sourceId)
  if(!r?.candidate||r.readmeOnly||r.kind!=='repo'||r.identity?.topLevelOnly||
     typeof r.candidate.parentId!=='string'||!commitPattern.test(r.candidate.baseCommit??'')||
     !candidateParent||r.id!==sourceId||path.dirname(r.root)!==candidateParent||
     !/^candidate-[A-Za-z0-9]+$/u.test(path.basename(r.root)))
   throw error('isolated_candidate_required','Choose an active isolated Mastermind candidate.')
  const p=fs.lstatSync(candidateParent)
  if(!p.isDirectory()||fs.realpathSync(candidateParent)!==candidateParent||p.uid!==process.getuid()||(p.mode&0o077)!==0)
   throw error('isolated_candidate_required','The registered candidate parent is not an ordinary private directory.')
  statBound(r);return r
 }
 const stopJob=j=>{
  if(!finalStatus.has(j.status)&&j.status!=='stopping'){j.status='stopping';j.httpEvidence?.finish();try{j.worker.send({type:'stop'})}catch{}}
  return j.closed?Promise.resolve():j.ended
 }
 const finish=(j,values)=>{
  if(finalStatus.has(j.status))return
  Object.assign(j,values,{finishedAt:Date.now()});j.httpEvidence?.finish()
 }
 return {
  hasActive(sourceId){return preparing.has(sourceId)||[...jobs.values()].some(j=>j.sourceId===sourceId&&!j.closed)},
  async start(a){
   const fromBuild=Object.hasOwn(a??{},'buildRunId')
   const useProfile=Object.hasOwn(a??{},'runtimeProfile'),runtimeProfile=useProfile?a.runtimeProfile:undefined
   checkArgs(a,['sourceId','candidateCommit',...(fromBuild?['buildRunId']:[]),...(useProfile?['runtimeProfile']:[])])
   if(useProfile&&(!fromBuild||runtimeProfile!==PROCHAT_PUBLIC_SITE_PROFILE))
    throw error('app_runtime_profile_invalid','Use the public-site profile only with an exact sealed ProChat build receipt.')
   if(!commitPattern.test(a.candidateCommit??''))
    throw error('exact_candidate_commit_required','Supply the candidate’s exact full current Git commit SHA.')
   if(process.platform!=='darwin')throw error('app_sandbox_unavailable','This runtime needs the verified macOS containment boundary.')
   for(const [id,j] of jobs)if(j.finishedAt&&Date.now()-j.finishedAt>900_000)jobs.delete(id)
   if(jobs.size>=32||preparing.size+[...jobs.values()].filter(j=>!j.closed).length>=2)
    throw error('app_runtime_capacity','Stop an existing preview first.')
   const r=source(a.sourceId)
   const checkProfile=()=>{
    if(useProfile&&authorizeRuntimeProfile?.(r,runtimeProfile)!==true)
     throw error('app_runtime_profile_denied','The public-site profile requires the registered ProChat repository and unchanged origin.')
   }
   checkProfile()
   if(preparing.has(a.sourceId)||[...jobs.values()].some(j=>j.sourceId===a.sourceId&&!j.closed))throw error('app_runtime_already_active','Stop this candidate’s existing runtime first.')
   if(typeof resolveRuntime!=='function')throw error('candidate_runtime_unverified','No trusted candidate runtime resolver is available.')
   let root,j
   preparing.add(a.sourceId)
   try{
    const first=runtimeBinding(await resolveRuntime(a))
    root=fs.mkdtempSync('/private/tmp/mastermind-app-')
    const workspace=path.join(root,'work'),scratch=path.join(root,'job')
    fs.mkdirSync(workspace,{mode:0o700});fs.mkdirSync(scratch,{mode:0o700})
    if(fromBuild&&(!uuid.test(a.buildRunId??'')||typeof materializeStandalone!=='function'))throw error('next_receipt_required','Use an exact sealed standalone build receipt.')
    const meta=fromBuild?await materializeStandalone(r,a,first,workspace):snapshot(r,a.candidateCommit,workspace)
    const second=runtimeBinding(await resolveRuntime(a))
    if(!same(binding(r),binding(source(a.sourceId)))||cli(r.root,'rev-parse','HEAD').toString().trim()!==a.candidateCommit||
      !same([first.runtime,first.runtimeVersion,first.dev,first.ino,first.mtime,first.size],[second.runtime,second.runtimeVersion,second.dev,second.ino,second.mtime,second.size]))
     throw error('app_source_changed','Source or runtime identity changed before launch.')
    if(useProfile&&meta.framework!=='next-standalone')throw error('app_runtime_profile_denied','The public-site profile requires a verified Next standalone artifact.')
    checkProfile()
    if([...jobs.values()].some(x=>x.sourceId===a.sourceId&&!x.closed)||[...jobs.values()].filter(x=>!finalStatus.has(x.status)).length>=2)
     throw error('app_runtime_capacity','Stop an existing preview first.')
    j={runtimeId:randomUUID(),sourceId:a.sourceId,candidateCommit:a.candidateCommit,status:'starting',
     startedAt:Date.now(),nodeVersion:second.nodeVersion,npmVersion:second.npmVersion,artifactDigest:meta.artifactDigest,framework:meta.framework,buildRunId:a.buildRunId,runtimeProfile,sourceBinding:binding(r)}
    const child=fork(worker,[],{cwd:'/private/tmp',env:SAFE_ENV,execArgv:[],stdio:['ignore','ignore','ignore','ipc']})
    j.worker=child; jobs.set(j.runtimeId,j);preparing.delete(a.sourceId)
    let wake
    const ready=new Promise(resolve=>{wake=resolve})
    const startup=setTimeout(()=>wake(),1700)
    j.ended=new Promise(resolve=>{
     child.once('error',()=>{finish(j,{status:'failed',reasonCode:'app_supervisor_error'});wake()})
     child.once('exit',()=>{finish(j,{status:'interrupted',reasonCode:'app_supervisor_lost'});wake()})
     child.once('close',()=>{j.closed=true;finish(j,{status:'interrupted',reasonCode:'app_supervisor_lost'});wake();resolve();try{fs.rmSync(root,{recursive:true,force:true})}catch{}})
    })
    child.on('message',m=>{
     if(!m||typeof m!=='object')return
     if(m.type==='ready'&&j.status==='starting'){
      Object.assign(j,{status:'ready',port:m.port,expiresAt:m.expiresAt});wake()
     }
     if(m.type==='http-evidence'&&m.evidenceId===j.httpEvidence?.id)j.httpEvidence.finish(m.result)
     if(m.type==='metadata')Object.assign(j,{stdoutBytes:m.stdoutBytes,stderrBytes:m.stderrBytes})
     if(m.type==='final'&&finalStatus.has(m.status)){
      finish(j,{status:m.status,reasonCode:m.reasonCode,exit:m.exitCode,stdoutBytes:m.stdoutBytes,stderrBytes:m.stderrBytes});wake()
     }
    })
    child.send({type:'start',root,workspace,scratch,entry:meta.entry,runtime:second,runtimeProfile,maintenanceVariable:useProfile?operatorConfig().preview?.maintenanceVariable:undefined,ttlMs,receiptHttpOnly:!!meta.framework})
    await ready;clearTimeout(startup)
    return view(j)
   }catch(e){if(!j&&root)try{fs.rmSync(root,{recursive:true,force:true})}catch{};throw e}
   finally{preparing.delete(a.sourceId)}
  },
  inspect(a){
   checkArgs(a,['sourceId','runtimeId'])
   const j=typeof a.runtimeId==='string'&&uuid.test(a.runtimeId)&&jobs.get(a.runtimeId)
   if(!j||j.sourceId!==a.sourceId)throw error('app_runtime_not_found','No owned preview receipt matches this candidate and runtime.')
   try{
    if(!same(j.sourceBinding,binding(source(a.sourceId))))throw Error('candidate changed')
   }catch{
    void stopJob(j)
    throw error('candidate_identity_changed','This preview’s source was revoked or changed. Stop has been requested for its original owned handle.')
   }
   return view(j)
  },
  async checkHttp(a){
   checkArgs(a,['sourceId','runtimeId','route'])
   if(!isEvidenceRoute(a.route))throw error('http_evidence_route_invalid','Choose a single ordinary absolute app route without a URL, query, fragment, or dot segment.')
   const j=typeof a.runtimeId==='string'&&uuid.test(a.runtimeId)&&jobs.get(a.runtimeId)
   if(!j||j.sourceId!==a.sourceId)throw error('app_runtime_not_found','No owned preview receipt matches this candidate and runtime.')
   const assertLive=()=>{
    if(j.status!=='ready'||j.closed||!j.worker.connected||Date.now()+3200>=j.expiresAt)
     throw error('http_evidence_runtime_not_ready','The exact preview is not ready or is ending.')
    try{
     if(!same(j.sourceBinding,binding(source(a.sourceId))))throw Error('candidate changed')
    }catch{
     void stopJob(j)
     throw error('candidate_identity_changed','This preview’s source was revoked or changed. Stop has been requested for its original owned handle.')
    }
   }
   assertLive()
   if(j.httpEvidence||(j.httpEvidenceCount??0)>=12)
    throw error('http_evidence_budget','This preview has an evidence call in progress or has reached its evidence limit.')
   const evidenceId=randomUUID()
   j.httpEvidenceCount=(j.httpEvidenceCount??0)+1
   const result=await new Promise(resolve=>{
    const finish=value=>{
     clearTimeout(timer)
     if(j.httpEvidence?.id===evidenceId)j.httpEvidence=undefined
     resolve(value??{status:'failed',reasonCode:'http_evidence_interrupted'})
    }
    const timer=setTimeout(()=>finish({status:'failed',reasonCode:'http_evidence_timeout'}),3100)
    j.httpEvidence={id:evidenceId,finish}
    try{j.worker.send({type:'http-evidence',evidenceId,route:a.route},cause=>{if(cause)finish()})}catch{finish()}
   })
   // Recheck identity after the response, so expired/revoked previews cannot
   // provide what appears to be a current positive receipt.
   if(result.status==='recorded')assertLive()
   return {evidenceId,sourceId:j.sourceId,runtimeId:j.runtimeId,candidateCommit:j.candidateCommit,
    artifactDigest:j.artifactDigest,...(j.runtimeProfile?{runtimeProfile:j.runtimeProfile}:{}),kind:'candidate_http',browserExecuted:false,
    retainedResponseContent:false,recordedAt:new Date().toISOString(),...result}
  },
  async stop(a){
   checkArgs(a,['sourceId','runtimeId'])
   const j=typeof a.runtimeId==='string'&&uuid.test(a.runtimeId)&&jobs.get(a.runtimeId)
   if(!j||j.sourceId!==a.sourceId)throw error('app_runtime_not_found','No owned preview receipt matches this candidate and runtime.')
   // The existing UUID/source-bound handle can stop after revoked filesystem access; never resolve a pid by path.
   let safetyTimeout
   await Promise.race([stopJob(j),new Promise(resolve=>{safetyTimeout=setTimeout(resolve,1500)})])
   clearTimeout(safetyTimeout)
   return view(j)
  },
 }
}
