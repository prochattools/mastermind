import fs from 'node:fs/promises'
import path from 'node:path'
import {constants,lstatSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {execFileSync} from 'node:child_process'
import {candidateDependencyRuntimeStatus} from './chat-npm-integrity.mjs'

import {OperationPolicyError} from './chat-operation-policy.mjs'

const sealAdmission=(code,message,remediation)=>new OperationPolicyError('seal_'+code,message,remediation)
const freshCandidate='Create a fresh disposable candidate at the exact commit, verify dependencies and seal before running a standard build.'

const git=(root,...args)=>execFileSync('/usr/bin/git',['--no-replace-objects','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','protocol.allow=never','-C',root,...args],{
 env:{PATH:'/usr/bin:/bin',HOME:'/var/empty',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_OPTIONAL_LOCKS:'0',GIT_NO_LAZY_FETCH:'1'},encoding:'utf8',timeout:4500,maxBuffer:2**20})
const sha=b=>createHash('sha256').update(b).digest('hex')
const hex=/^[a-f0-9]{64}$/u
const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u
const credential=/-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----|\b(?:ghp_|github_pat_|sk_live_)[A-Za-z0-9_-]{20,}|\bAKIA[A-Z0-9]{16}\b/u
const skip=/^\.DS_Store$|\.(?:node|dylib|so(?:\.\d+)*|dll|exe|sh|bash|zsh)$/iu
const prohibited=/^\.env(?:$|\.)|^\.(?:git|ssh|aws|npmrc)(?:$|\.)|\.(?:pem|p12|pfx|key|sqlite[0-9]?)$/iu
const allowedRoot=new Set(['.next','node_modules','server.js','package.json','public','content'])
const safe=/^[\w. @!()+\[\],-]{1,140}$/u
const limits={files:18000,total:180*1024*1024,file:28*1024*1024,depth:27}
const fail=()=>Error('The verified Next standalone artifact is unavailable or changed. Rebuild a fresh isolated candidate.')
export function exactStandaloneInputs(r,job,{proofDir}={}){
 if(!r.candidate||r.root!==job.root||r.identity.device!==job.device||r.identity.inode!==job.inode)
  throw sealAdmission('candidate_required','A sealed Next build requires the exact isolated candidate.',freshCandidate)
 if(job.packageDir!=='.'||job.manager!=='npm'||job.task!=='build'||job.command!=='npm run build'||
    job.install||job.prisma||job.network!==false)
  throw sealAdmission('build_contract','Sealing requires the candidate root npm build with no network.', 'Select the root build task on an eligible isolated Next candidate.')
 let pkg,lock
 try{
  if(git(r.root,'rev-parse','--show-toplevel').trim()!==r.root||
     git(r.root,'rev-parse','HEAD').trim()!==job.head||git(r.root,'remote').trim())
   throw sealAdmission('checkout_identity','The exact candidate commit or isolation did not verify.',freshCandidate)
  const dirty=git(r.root,'status','--porcelain=v1','--untracked-files=normal','--ignore-submodules=none','-z')
  if(dirty)throw sealAdmission('checkout_dirty','A sealed Next build requires a clean candidate.','Review local staged, untracked, or modified files. Do not discard them.')
  pkg=JSON.parse(git(r.root,'show','HEAD:package.json'))
  lock=JSON.parse(git(r.root,'show','HEAD:package-lock.json'))
 }catch(e){
  if(e instanceof OperationPolicyError)throw e
  throw sealAdmission('checkout_unverified','The exact Next candidate or its tracked package inputs could not be verified.',freshCandidate)
 }
 const nextVersion=lock.packages?.['node_modules/next']?.version
 if(!['next build','next build --webpack'].includes(pkg.scripts?.build)||pkg.workspaces||!/^1[56]\.\d+\.\d+$/u.test(nextVersion??''))
  throw sealAdmission('framework_unsupported','The tracked package does not match the supported standalone Next build contract.', 'Use a non-workspace Next 15 or 16 candidate with the supported root build and tracked lockfile.')
 if(!hex.test(job.runtimeVersion??'')||!hex.test(job.lockVersion??'')||
    candidateDependencyRuntimeStatus({root:r.root,lockVersion:job.lockVersion,runtimeVersion:job.runtimeVersion,proofDir}).status!=='verified')
  throw sealAdmission('dependencies_unverified','The exact candidate dependency and runtime receipt did not verify.', 'Select the compatible runtime and verify an installation against the exact tracked lockfile.')
 return {nextVersion}
}
const statKey=s=>[s.dev,s.ino,s.size,s.ctimeMs,s.mtimeMs].join(',')
async function ordinaryRead(p,stat){
 const fd=await fs.open(p,constants.O_RDONLY|constants.O_NOFOLLOW)
 try{
  if(statKey(await fd.stat())!==statKey(stat))throw fail()
  const b=await fd.readFile()
  if(b.length!==stat.size||statKey(await fd.stat())!==statKey(stat))throw fail()
  return b
 }finally{await fd.close()}
}
export function assertFreshNextPath(root){
 try{lstatSync(path.join(root,'.next'))}catch(e){
  if(e.code==='ENOENT')return
  throw sealAdmission('output_unverified','The existing Next output path could not be verified.',freshCandidate)
 }
 throw sealAdmission('output_exists','A sealed Next build requires a fresh disposable candidate with no .next output.',freshCandidate)
}
// This path consumes only the fixed layout of the qualified build, never a caller path.
export async function sealStandalone(root,target,{signal}={}){
 const next=path.join(root,'.next'),source=path.join(next,'standalone')
 let files=0,bytes=0
 const deadline=Date.now()+15000
 let entries=0
 const hashes=[]
 const metadata=new Map()
 const dir=async p=>{const s=await fs.lstat(p);if(!s.isDirectory()||await fs.realpath(p)!==p)throw fail()}
 async function walk(src,rel,depth){
  if(signal?.aborted||Date.now()>deadline||++entries>limits.files*2||depth>limits.depth||rel.length>480)throw fail()
  const st=await fs.lstat(src),base=path.basename(src)
  if(!safe.test(base)||base==='.'||base==='..'||st.isSymbolicLink()||await fs.realpath(src)!==src||prohibited.test(base))throw fail()
  if(skip.test(base)){if(!st.isFile())throw fail();return}
  if(st.isDirectory()){
   if(target)await fs.mkdir(path.join(target,rel),{mode:0o700})
   hashes.push([rel,null]);const names=await fs.readdir(src)
   if(names.length>limits.files)throw fail()
   for(const name of names.sort())await walk(path.join(src,name),rel+'/'+name,depth+1)
   if(statKey(st)!==statKey(await fs.lstat(src)))throw fail()
   return
  }
  if(!st.isFile()||st.nlink!==1||++files>limits.files||(bytes+=st.size)>limits.total||st.size>limits.file)throw fail()
  const b=await ordinaryRead(src,st)
  if(credential.test(b.toString('latin1')))throw fail()
  if(['.next/required-server-files.json','.next/BUILD_ID','node_modules/next/package.json','server.js'].includes(rel))metadata.set(rel,b)
  if(target)await fs.writeFile(path.join(target,rel),b,{mode:0o400,flag:'wx'})
  hashes.push([rel,sha(b)])
 }
 await dir(next);await dir(source)
 const roots=await fs.readdir(source),rootStat=await fs.lstat(source)
 if(roots.length>allowedRoot.size+1)throw fail()
 for(const name of roots.sort()){
  if(!allowedRoot.has(name)&&name!=='.DS_Store')throw fail()
  await walk(path.join(source,name),name,0)
 }
 if(!hashes.some(([p])=>p.startsWith('.next/static/'))){
  await dir(path.join(next,'static'))
  await walk(path.join(next,'static'),'.next/static',1)
 }
 if(!hashes.some(([p])=>p.startsWith('public/'))){
  try{await walk(path.join(root,'public'),'public',0)}catch(e){if(e.code!=='ENOENT'||e.path!==path.join(root,'public'))throw e}
 }
 if(statKey(rootStat)!==statKey(await fs.lstat(source)))throw fail()
 const at=n=>{const b=metadata.get(n);if(!b)throw fail();return b.toString('utf8')}
 const config=JSON.parse(at('.next/required-server-files.json')).config
 const nextVersion=JSON.parse(at('node_modules/next/package.json')).version
 if(config?.distDir!=='.next'||config?.output!=='standalone'||
    Object.keys(config?.env??{}).length||!at('.next/BUILD_ID').trim()||
    !at('server.js').includes('next/dist/server/lib/start-server'))throw fail()
 return {schema:1,type:'next-standalone',artifactDigest:sha(JSON.stringify(hashes)),files,bytes,nextVersion}
}
export async function openSealedStandalone(r,commit,runId,job,runtime,workspace,{proofDir}={}){
 if(!uuid.test(runId??'')||job?.runId!==runId||job.sourceId!==r.id||job.head!==commit||job.status!=='completed'||
    job.verified!==true||job.sandbox!==true||job.executionNetwork!==false||job.runtimeVersion!==runtime.runtimeVersion||
    job.runtimeSelectionRevision!==runtime.runtimeSelectionRevision||job.standalone?.type!=='next-standalone')throw fail()
 const {nextVersion}=exactStandaloneInputs(r,job,{proofDir})
 const actual=await sealStandalone(r.root,workspace)
 if(nextVersion!==actual.nextVersion||!Object.entries(actual).every(([k,v])=>job.standalone[k]===v))throw fail()
 exactStandaloneInputs(r,job,{proofDir})
 return {entry:'server.js',artifactDigest:actual.artifactDigest,framework:'next-standalone'}
}
