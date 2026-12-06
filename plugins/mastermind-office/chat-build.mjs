import {operatorWorkerArgs} from '../../operator-config.mjs'
import {OperationPolicyError} from './chat-operation-policy.mjs'
import {candidatePrismaDefinition,prismaTask} from './chat-prisma.mjs'
import {assertRuntimeInstalled,inspectInstalledRuntimes,readNpmLockForRuntime,selectCompatibleRuntime} from './chat-runtime.mjs'
import {candidateDependencyRuntimeStatus} from './chat-npm-integrity.mjs'
import {candidateInstallDefinition,npmTask} from './chat-candidate.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {spawn} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {randomUUID} from 'node:crypto'
import {state,readState,save,projectRoot,projectPath,git,sha} from '../mastermind-mcp/trust.mjs'
import {boundPath} from './chat-sources.mjs'
import {exactStandaloneInputs,assertFreshNextPath} from './chat-next-artifact.mjs'
export const buildKinds=['build','test','lint','typecheck']
const tasks=new Set(buildKinds)
const scriptName=/^[A-Za-z0-9][A-Za-z0-9:_.-]{0,79}$/
const here=path.dirname(fileURLToPath(import.meta.url))
const prefix='chat-build-'
const terminal=new Set(['completed','failed','cancelled','interrupted'])
function idFile(runId,jobState=state){
 if(typeof runId!=='string'||!/^[a-f0-9-]{36}$/.test(runId))throw Error('Use an exact job ID.')
 return path.join(jobState,prefix+runId+'.json')
}
function packageManifest(root,packageDir='.'){
 if(typeof packageDir!=='string'||(packageDir!=='.'&&!/^[A-Za-z0-9_@.-]+(?:\/[A-Za-z0-9_@.-]+)*$/.test(packageDir)))throw Error('Choose a subdirectory inside the project.')
 const rel=packageDir==='.'?'package.json':packageDir+'/package.json'
 if(!boundPath(root,rel))throw Error('Build manifest is outside the activated source.')
 const f=projectPath(root,rel)
 if(fs.lstatSync(f).size>65536)throw Error('Build manifest is too large.')
 const raw=fs.readFileSync(f)
 const pkg=JSON.parse(raw.toString('utf8'))
 return {pkg,manifest:sha(raw),packageDir,dir:path.dirname(f)}
}
export function listBuildScripts(root,packageDir){
 const {pkg,manifest,packageDir:resolved}=packageManifest(root,packageDir)
 const scripts=Object.entries(pkg.scripts??{}).filter(([k,v])=>scriptName.test(k)&&typeof v==='string'&&v.trim()).map(([k])=>k).sort()
 return {packageDir:resolved,manifestVersion:manifest,scripts,network:false}
}
const storedRuntime=/^[a-f0-9]{64}$/
const runtimeKey=r=>sha(r.id+'\0'+r.root)
const selectionPath=(r,root)=>path.join(root,'chat-candidate-runtime-'+runtimeKey(r)+'.json')
const runtimePublic=r=>({nodeVersion:r.nodeVersion,npmVersion:r.npmVersion})
function selectionIdentity(r){
 if(!r.candidate||r.readmeOnly||r.kind!=='repo'||r.identity.topLevelOnly||typeof r.id!=='string')throw Error('Runtime selection is limited to isolated Mastermind candidates.')
 return {sourceId:r.id,root:r.root,device:r.identity.device,inode:r.identity.inode}
}
function runtimePreference(r,runtimeState,{reselectExplicitly=false}={}){
 const identity=selectionIdentity(r),pref=readState(selectionPath(r,runtimeState),null)
 if(pref===null)return {mode:'auto',revision:null}
 const shape=typeof pref==='object'&&!Array.isArray(pref)&&pref.schema===1&&storedRuntime.test(pref.revision??'')&&
    Number.isSafeInteger(pref.device)&&pref.device>0&&Number.isSafeInteger(pref.inode)&&pref.inode>0&&
    (pref.requireCurrentDependencyProof===undefined||pref.requireCurrentDependencyProof===true)&&
    (pref.mode==='auto'||pref.mode==='explicit'&&storedRuntime.test(pref.runtimeVersion??'')&&typeof pref.nodeVersion==='string')
 const sameCandidate=shape&&['sourceId','root','inode'].every(k=>pref[k]===identity[k])
 if(sameCandidate&&pref.device===identity.device)return pref
 if(sameCandidate&&reselectExplicitly){
  // The source registry was already reauthorized; confirm the current
  // filesystem identity independently. Never carry the old selection across.
  const current=projectRoot(r.root)
  if(current.device===identity.device&&current.inode===identity.inode)
   return {mode:'recovery',revision:null,requireCurrentDependencyProof:true}
 }
 throw new OperationPolicyError('candidate_runtime_identity_changed','The saved runtime selection no longer matches this exact candidate.',
  'After verifying the same registered candidate, explicitly select an installed Node version. A different path or inode needs owner recovery.')
}
function candidateRuntimeInput(r){
 const {pkg,dir}=packageManifest(r.root,'.')
 const {lock,lockVersion}=readNpmLockForRuntime(dir)
 return {pkg,lock,lockVersion}
}
export function candidateRuntime(r,{runtimeState=state,available}={}){
 const choice=runtimePreference(r,runtimeState)
 const {pkg,lock}=candidateRuntimeInput(r)
 const runtime=selectCompatibleRuntime({pkg,lock,available,...(choice.mode==='explicit'?{nodeVersion:choice.nodeVersion,runtimeVersion:choice.runtimeVersion}:{})})
 return {...runtime,runtimeSelection:choice.mode,runtimeSelectionRevision:choice.revision,requireCurrentDependencyProof:choice.requireCurrentDependencyProof===true}
}
export function assertCandidateRuntimeDependencies(r,runtime,{runtimeState=state}={}){
 const {lockVersion}=candidateRuntimeInput(r)
 if(!lockVersion)return {status:'no_npm_lock'}
 const proof=candidateDependencyRuntimeStatus({root:r.root,lockVersion,runtimeVersion:runtime.runtimeVersion,proofDir:runtimeState})
 if(['different_runtime','stale'].includes(proof.status)||(runtime.runtimeSelection==='explicit'||runtime.requireCurrentDependencyProof===true)&&proof.status!=='verified'){
  throw new OperationPolicyError('candidate_dependencies_unverified',
   'Candidate dependencies are not verified for the selected Node/npm runtime. Reinstall candidate dependencies before using this runtime.',
   'Run installWorkbenchCandidateDependencies for the exact source, then verify the new dependency receipt before building or generating Prisma.')
 }
 return proof
}
export function buildDefinition(root,task,packageDir,{runtime:preferred}={}){
 if(typeof task!=='string'||!scriptName.test(task))throw Error('Use an exact repository script name without arguments.')
 const {pkg,manifest,packageDir:resolved,dir}=packageManifest(root,packageDir)
 if(!pkg.scripts||!Object.hasOwn(pkg.scripts,task)||typeof pkg.scripts[task]!=='string'||!pkg.scripts[task].trim())throw Error('This package does not define the requested script.')
 const manager=pkg.packageManager?.match(/^(npm|pnpm|yarn)@/)?.[1]??(fs.existsSync(path.join(dir,'pnpm-lock.yaml'))?'pnpm':fs.existsSync(path.join(dir,'yarn.lock'))?'yarn':'npm')
 // The configured build recipe is the package script; no caller-supplied shell or arguments.
 const {lock,lockVersion}=manager==='npm'?readNpmLockForRuntime(dir):{}
 const runtime=preferred?{...preferred,...selectCompatibleRuntime({pkg,lock,available:[preferred],nodeVersion:preferred.nodeVersion})}:
  selectCompatibleRuntime({pkg,lock})
 return {command:manager+' run '+task,packageDir:resolved,manifest,manager,...runtime,...(lockVersion?{lockVersion}:{})}
}
function prismaDefinition(r,schemaPath,network,runtime){
 const {pkg,manifest,dir}=packageManifest(r.root,'.')
 const {lock,lockVersion}=readNpmLockForRuntime(dir)
 const def=candidatePrismaDefinition(r,schemaPath,network)
 return {...def,...(runtime??selectCompatibleRuntime({pkg,lock})),manifest,lockVersion}
}
export function jobDefinition(job,r,options={}){
 const runtime=r.candidate?candidateRuntime(r,options):undefined
 if(runtime&&!job.install)assertCandidateRuntimeDependencies(r,runtime,options)
 return job.install?candidateInstallDefinition(r,job.network,{runtime}):
  job.prisma?prismaDefinition(r,job.schemaPath,job.network,runtime):buildDefinition(r.root,job.task,job.packageDir,{runtime})
}
export function matchesBuild(job,r,options={}){
 const current=jobDefinition(job,r,options)
 return r.root===job.root&&r.identity.device===job.device&&r.identity.inode===job.inode&&
  git(r.root,['rev-parse','HEAD']).trim()===job.head&&
  (job.installManifest===undefined||current.installManifest===job.installManifest)&&
  current.manifest===job.manifest&&(job.lockVersion===undefined||current.lockVersion===job.lockVersion)&&
  current.schemaVersion===job.schemaVersion&&current.cliVersion===job.cliVersion&&current.engineRevision===job.engineRevision&&
  (job.runtimeSelectionRevision===undefined||current.runtimeSelectionRevision===job.runtimeSelectionRevision)&&
  (job.runtimeVersion===undefined||current.runtimeVersion===job.runtimeVersion)
}

function snapshot(j){
 const {root,device,inode,head,pid,manifest,runtime,runtimeVersion,runtimeSelectionRevision,command,...visible}=j
 if(j.status==='running'){try{process.kill(pid,0)}catch{visible.status='interrupted'}}
 if(j.install&&j.status==='completed'&&j.integrity?.verified!==true){
  visible.status='failed';visible.verified=false;visible.verificationLegacy=true
  visible.error='This install predates archive verification. Rerun candidate dependency installation before using it.'
 }

 if(j.status==='queued'&&Date.now()-j.createdAt>30000)visible.status='interrupted'
 return visible
}
export function buildJobTools(find,{launch=spawn,runtimeState=state,jobState=state,available}={}){
 const options={runtimeState,available}
 function assertIdle(){
  for(const name of fs.readdirSync(jobState)){
   if(!/^chat-build-[a-f0-9-]{36}\.json$/.test(name))continue
   const prev=readState(path.join(jobState,name),null)
   if(prev&&!terminal.has(snapshot(prev).status))throw new OperationPolicyError('build_already_running','An Office build is already running. Check or cancel it first.','Read or cancel the existing exact job receipt, then retry.')
  }
 }
 function source(sourceId){
  const r=find(sourceId)
  if(r.kind!=='repo'||r.readmeOnly||r.identity.topLevelOnly||git(r.root,['rev-parse','--show-toplevel']).trim()!==r.root)throw Error('Build from an activated Git repository.')
  return r
 }
 function list({sourceId,packageDir}){return {sourceId,...listBuildScripts(source(sourceId).root,packageDir)}}
 function context(r,pref=runtimePreference(r,runtimeState)){
  const {pkg,lock,lockVersion}=candidateRuntimeInput(r)
  const observed=available??inspectInstalledRuntimes()
  const byVersion=new Map()
  for(const pair of observed){
   if(!pair.nodeVersion||!pair.npmVersion)continue
   const value=runtimePublic(pair),key=value.nodeVersion+'/'+value.npmVersion
   if(!byVersion.has(key)){
    let compatible=false
    try{selectCompatibleRuntime({pkg,lock,available:[pair],nodeVersion:pair.nodeVersion});compatible=true}catch{}
    byVersion.set(key,{...value,compatible})
   }
  }
  let effective=null,incompatibility
  try{effective=candidateRuntime(r,options)}catch(e){incompatibility=e.message}
  const dependencies=effective&&lockVersion?candidateDependencyRuntimeStatus({root:r.root,lockVersion,
   runtimeVersion:effective.runtimeVersion,proofDir:runtimeState}).status:'no_npm_lock'
  return {sourceId:r.id,runtimeSelection:pref.mode,requestedNodeVersion:pref.nodeVersion??null,
   selected:effective?runtimePublic(effective):null,installed:[...byVersion.values()].slice(0,40),
   dependencyStatus:dependencies,requiresDependencyInstall:['different_runtime','stale'].includes(dependencies)||(pref.mode==='explicit'||pref.requireCurrentDependencyProof===true)&&dependencies!=='verified'&&dependencies!=='no_npm_lock',
   ...(incompatibility?{incompatibility}:{})}
 }
 function runtime({sourceId}){return context(source(sourceId))}
 function setRuntime({sourceId,nodeVersion}){
  const r=source(sourceId),identity=selectionIdentity(r)
  assertIdle()
  const prior=runtimePreference(r,runtimeState,{reselectExplicitly:typeof nodeVersion==='string'&&nodeVersion!=='auto'})
  const {pkg,lock}=candidateRuntimeInput(r)
  if(typeof nodeVersion!=='string')throw Error('Use an exact installed Node version or auto.')
  const chosen=selectCompatibleRuntime({pkg,lock,available,...(nodeVersion==='auto'?{}:{nodeVersion})})
  const mode=nodeVersion==='auto'?'auto':'explicit'
  if(prior.mode===mode&&(mode==='auto'||prior.runtimeVersion===chosen.runtimeVersion))return context(r,prior)
  const pref={schema:1,...identity,mode,revision:sha(randomUUID()),...(prior.requireCurrentDependencyProof===true?{requireCurrentDependencyProof:true}:{}),...(mode==='explicit'?{nodeVersion:chosen.nodeVersion,runtimeVersion:chosen.runtimeVersion}:{})}
  save(selectionPath(r,runtimeState),pref)
  return context(r,pref)
 }
 function start({sourceId,task,packageDir,manifestVersion,install=false,prisma=false,schemaPath,network=false,sealNextStandalone=false}){
  const r=source(sourceId)
  if((!install&&task===npmTask)||(!prisma&&task===prismaTask))throw Error('Use the dedicated candidate task tool.')
  const {packages:_packages,plan:_plan,...def}=jobDefinition({install,prisma,schemaPath,network,task,packageDir},r,options)
  if(!install&&!prisma&&(!tasks.has(task)||manifestVersion!==undefined)&&manifestVersion!==def.manifest)throw Error('Read the current package script list first; no job started.')
  assertIdle()
  const runId=randomUUID(),file=idFile(runId,jobState)
  const job={runId,sourceId,task,root:r.root,device:r.identity.device,inode:r.identity.inode,head:git(r.root,['rev-parse','HEAD']).trim(),
   ...def,status:'queued',createdAt:Date.now(),verified:false,network:(install||prisma)&&network===true}
  if(sealNextStandalone){
   exactStandaloneInputs(r,job,{proofDir:runtimeState});
   assertFreshNextPath(r.root)
   job.sealNextStandalone=true
  }
  save(file,job)
  let child
  try{
   if(!available)assertRuntimeInstalled(def)
   child=launch(def.runtime,operatorWorkerArgs('build',[runId]),{
    detached:true,stdio:'ignore',env:{HOME:os.homedir(),PATH:path.dirname(def.runtime)+':/opt/homebrew/bin:/usr/bin:/bin',GIT_CONFIG_NOSYSTEM:'1'}})
   child.on('error',()=>{try{save(file,{...job,status:'failed',error:'The local build process did not start.'})}catch{}})
   child.unref()
  }catch(e){
   save(file,{...job,status:'failed',error:'The local build process did not start.'})
   throw new OperationPolicyError('build_worker_launch_failed','The local build process did not start.','Check the latest Office build receipt and verify the installed Node/npm runtime.')
  }
  return snapshot(job)
 }
 function view({sourceId,runId},cancel=false){
  const r=source(sourceId)
  const j=readState(idFile(runId,jobState),null)
  if(!j||j.sourceId!==sourceId||j.root!==r.root||j.device!==r.identity.device||j.inode!==r.identity.inode)throw Error('No job in this exact source.')
  const out=snapshot(j)
  if(cancel&&!terminal.has(out.status)){
   fs.closeSync(fs.openSync(idFile(runId,jobState)+'.cancel','a',0o600))
   out.cancellationRequested=true
  }
  return out
 }
 function recent({sourceId}){
  const r=source(sourceId),head=git(r.root,['rev-parse','HEAD']).trim()
  const candidates=[]
  for(const name of fs.readdirSync(jobState)){
   if(!/^chat-build-[a-f0-9-]{36}\.json$/.test(name))continue
   const j=readState(path.join(jobState,name),null)
   if(!j||j.sourceId!==sourceId||j.root!==r.root||j.device!==r.identity.device||j.inode!==r.identity.inode||j.head!==head)continue
   try{if(!matchesBuild(j,r,options))continue}catch{continue}
   candidates.push(j)
  }
  return {sourceId,head,checks:candidates.sort((a,b)=>b.createdAt-a.createdAt).slice(0,6).map(j=>{
   const {runId,task,packageDir,status,verified,createdAt,nodeVersion,npmVersion,runtimeSelection}=snapshot(j)
   return {runId,task,packageDir,status,verified,createdAt,nodeVersion,npmVersion,runtimeSelection}
  })}
 }
 function rawExact({sourceId,runId}){
  const r=source(sourceId),j=readState(idFile(runId,jobState),null)
  if(!j||!j.sealNextStandalone||j.sourceId!==sourceId||j.root!==r.root||j.device!==r.identity.device||j.inode!==r.identity.inode)throw Error('No sealed build for this exact candidate.')
  return j
 }
 return {list,start,view,recent,runtime,setRuntime,rawExact,assertIdle}
}
