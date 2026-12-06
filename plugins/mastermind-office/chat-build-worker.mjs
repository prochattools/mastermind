import {runCandidateNpmInstall,candidateDependencyReadPaths} from './chat-npm-integrity.mjs'
import {preparePrismaGeneration} from './chat-prisma.mjs'
import {observeRuntime} from './chat-runtime.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {buildChatTools} from './chat-tools.mjs'
import {readPublicBuildEnv} from './chat-public-build-env.mjs'
import {jobDefinition,matchesBuild} from './chat-build.mjs'
import {exactStandaloneInputs,assertFreshNextPath,sealStandalone} from './chat-next-artifact.mjs'
import {state,readState,save} from '../mastermind-mcp/trust.mjs'

const id=process.argv[2]
if(!/^[a-f0-9-]{36}$/.test(id??''))process.exit(2)
const file=path.join(state,'chat-build-'+id+'.json')
try{fs.closeSync(fs.openSync(file+'.started','wx',0o600))}catch{process.exit(3)}
const job=readState(file,null)
if(!job||job.status!=='queued'||Date.now()-job.createdAt>30000)process.exit(4)
const {sourceForBuild}=buildChatTools({ownerChat:true})
const cancel=new AbortController()
let actual={},prisma
const append=(status,extra={})=>save(file,{...job,...actual,status,updatedAt:Date.now(),...extra})
const interval=setInterval(()=>{
 try{if(fs.existsSync(file+'.cancel'))cancel.abort();sourceForBuild(job.sourceId)}catch{cancel.abort()}
},250)
const redact=text=>(text??'').split('\n').map(l=>/(?:-----BEGIN|Bearer\s+|ghp_|github_pat_|sk-[A-Za-z0-9-]{8,}|(?:secret|token|key|password)\s*[:=])/i.test(l)?'[potential credential omitted]':l).join('\n').slice(-4000)
const revalidate=()=>{
 if(cancel.signal.aborted||fs.existsSync(file+'.cancel'))throw Error('Cancelled before publication.')
 if(!matchesBuild(job,sourceForBuild(job.sourceId)))throw Error('Candidate or build inputs changed before publication.')
 observeRuntime(job)
 return true
}
try{
 const r=sourceForBuild(job.sourceId),def=jobDefinition(job,r)
 if(!matchesBuild(job,r)||def.command!==job.command)throw Error('Checkout or build definition changed; nothing ran.')
 if(fs.existsSync(file+'.cancel')){cancel.abort();throw Error('Cancelled before starting.')}
 actual=observeRuntime(job)
 append('running',{pid:process.pid,executionNetwork:false})
 let outcome
 if(job.install){
  outcome=await runCandidateNpmInstall({root:job.root,runtime:job.runtime,runtimeVersion:job.runtimeVersion,manifest:job.manifest,installManifest:job.installManifest,lockVersion:job.lockVersion,
   packages:def.packages,network:job.network,signal:cancel.signal,revalidate})
 }else{
  if(job.prisma)prisma=await preparePrismaGeneration({root:job.root,definition:def,signal:cancel.signal})
  revalidate()
  if(job.sealNextStandalone){exactStandaloneInputs(r,job);assertFreshNextPath(job.root)}
  const runner=await import('../runners/command-runner-mastermind-chat-v159.cjs')
  const runSafeCommand=runner.runSafeCommand??runner.default?.runSafeCommand
  if(typeof runSafeCommand!=='function')throw Error('The Chat build sandbox is unavailable.')
  const reads=r.candidate&&job.lockVersion?candidateDependencyReadPaths({root:job.root,lockVersion:job.lockVersion,runtimeVersion:job.runtimeVersion}):[]
  outcome=await runSafeCommand({sourceId:job.sourceId,sourceRoot:job.root,commandKind:'run_repo_shell',commandText:job.command,
   packageDir:job.packageDir,timeoutMs:300000,networkAccess:false,ownerShellWorktrees:[],chatPackageBuild:true,
   chatCandidateIpc:!!r.candidate,chatCandidateDependencyReads:reads,
   chatPublicBuildEnv:job.prisma?prisma.env:job.sealNextStandalone?{npm_config_ignore_scripts:'true',NEXT_TELEMETRY_DISABLED:'1'}:readPublicBuildEnv(job.root),signal:cancel.signal})
 }
 const sandbox=outcome.details?.repositorySandbox===true
 let ok=outcome.status==='completed'&&outcome.exitCode===0&&sandbox
 let generation
 if(ok)revalidate()
 if(ok&&job.prisma)generation=await prisma.verify({stdout:outcome.stdout})
 if(job.prisma)ok&&=generation?.verified===true
 if(job.install)ok&&=outcome.integrity?.verified===true
 let standalone
 if(ok&&job.sealNextStandalone){
  const expected=exactStandaloneInputs(sourceForBuild(job.sourceId),job)
  standalone=await sealStandalone(job.root,undefined,{signal:cancel.signal})
  if(standalone.nextVersion!==expected.nextVersion)throw Error('Generated standalone framework version did not match the verified lock.')
  revalidate();exactStandaloneInputs(sourceForBuild(job.sourceId),job)
 }
 const integrity=outcome.integrity&&{packages:outcome.integrity.packages,files:outcome.integrity.files,archiveFiles:outcome.integrity.archiveFiles,verified:outcome.integrity.verified===true}
 append(cancel.signal.aborted?'cancelled':ok?'completed':'failed',{verified:ok&&!cancel.signal.aborted,exitCode:outcome.exitCode,
  sandbox,executionNetwork:false,stdout:redact(outcome.stdout),stderr:redact(outcome.stderr),...(integrity?{integrity}:{}),...(generation?{generation}:{}),...(standalone?{standalone}:{}),
  ...(outcome.reason?{error:redact(outcome.reason)}:{})})
}catch(e){append(cancel.signal.aborted?'cancelled':'failed',{error:redact(e instanceof Error?e.message:'Local build failed.')})}
finally{
 clearInterval(interval)
 if(prisma)try{await prisma.dispose()}catch{/* A failed cache cleanup does not change the checked result. */}
}
