import {OperationPolicyError} from './chat-operation-policy.mjs'
import {prismaTask} from './chat-prisma.mjs'
import {integrateWorkbenchCandidate} from './chat-candidate-integration.mjs'
import {inspectAdvancedGit,inspectRepositoryArtifact,retirementRevision} from './chat-advanced-inspection.mjs'
import {makeCandidate,npmTask} from './chat-candidate.mjs'
import {EditTextError,editLimits,fileRanges,normalizeEditCreation,normalizeExactPatches,planExactPatches} from '../mastermind-mcp/text-edits.mjs'
import fs from 'node:fs'
import {openSealedStandalone} from './chat-next-artifact.mjs'
import path from 'node:path'
import {execFile} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {gitSummaryMeta} from './chat-ui.mjs'
import {awaitBuild,CheckpointInputError,checkpointTextLimits,goalTools,progressHint,projectContext,version} from './chat-orchestrator.mjs'
import {buildGitTools,discoverGithub} from './chat-git.mjs'
import {buildGitSyncTools} from './chat-git-sync.mjs'
import {assertCandidateRuntimeDependencies,buildJobTools,candidateRuntime} from './chat-build.mjs'
import {createAppRuntimeTools} from './chat-app-runtime.mjs'
import {admitsProChatPublicSite,PROCHAT_PUBLIC_SITE_PROFILE} from './chat-app-runtime-config.mjs'
import {deploymentTools} from './chat-deploy.mjs'
import {approve} from '../mastermind-mcp/approve.mjs'
import {boundPath,identifySource,label,writeWithinControlBoundary} from './chat-sources.mjs'
import {operatorConfig} from '../../operator-config.mjs'
import {operatorWorkerArgs} from '../../operator-config.mjs'
import {randomUUID} from 'node:crypto'
import {createRouter,dispatch,readWorkbenchText} from '../mastermind-mcp/workbench.mjs'
import {projectRoot,projectPath,git,sha,sourceId,state,readState,save,cleanText} from '../mastermind-mcp/trust.mjs'

let scans=0
function scan(operation,value,kind='any'){
 if(scans>=5)throw Error('Office is handling other lookups. Try this source once those finish.')
 scans++
 return new Promise((resolve,reject)=>{
  const child=execFile(process.execPath,operatorWorkerArgs('discovery',[operation,value,kind]),{timeout:5000,killSignal:'SIGKILL',maxBuffer:1024*1024,
   env:{HOME:operatorConfig().home,PATH:'/usr/bin:/bin'}},(error,stdout)=>{
    scans--;clearTimeout(watch)
    if(error){reject(Error('Office did not finish this lookup. Narrow it by repo or parent folder name.'));return}
    try{resolve(JSON.parse(stdout))}catch{reject(Error('Office did not return valid source results.'))}
   })
  const watch=setTimeout(()=>{
   child.kill('SIGKILL')
   reject(Error('Office did not finish this lookup. Narrow it by repo or parent folder name.'))
  },5500)
 })
}
export const installedProjects=[]
const S={type:'string'}
const contract=(required,properties)=>({type:'object',additionalProperties:false,required,properties})
const privatePart=/(?:^\.|(^|[-_])(?:secrets?|credentials?|tokens?|passwords?|keypairs?)(?:[-_.]|$)|\.(?:pem|p12|key)$)/i
const writeBlocked=/(?:^|\/)(?:AGENTS\.md|SKILL\.md|CLAUDE\.md|launchagents|launchdaemons)(?:\/|$)/i
const brainControl=/(?:^|\/)(?:ai\/policy|operations\/(?:specs|system-configs)|tools|runtime)(?:\/|$)/i
const mindStartupEdits=new Set(['AGENTS.md','00-start-here.md','00-current-context.md','00-memory-map.md']
 .map(file=>'system/agent-context/'+file))
const mindStartupReads=new Set([...mindStartupEdits,'system/mind-strategy.md'])
export class PathAccessError extends Error {
 constructor(reasonCode,message,path){
  super(message)
  this.details={reasonCode,...(path===undefined?{}:{path})}
 }
}
function policyPath(root,p){
 return !brainControl.test(p)
}
function safePath(p){
 return (typeof p==='string'&&p.length<=400&&!p.split('/').some(s=>!s||s==='..'||privatePart.test(s))&&!/[\\\x00-\x1f]/.test(p))
}
function noExtra(a,required,optional=[]){
 if(!a||typeof a!=='object'||Array.isArray(a)||required.some(k=>!Object.hasOwn(a,k))||Object.keys(a).some(k=>!required.includes(k)&&!optional.includes(k)))throw Error('Arguments exceed the Mastermind tool contract.')
}
const count={type:'integer',minimum:1}
const phases={type:'string',enum:['active','blocked','completed','stopped']}
const checkpointText=field=>({type:'string',minLength:1,maxLength:checkpointTextLimits[field]})
const goalFields={
 sourceId:S,goalId:S,revision:count,...Object.fromEntries(['objective','acceptance','limits','blocker','next','verification'].map(k=>[k,checkpointText(k)])),status:phases,
 steps:{type:'array',minItems:1,maxItems:12,items:contract(['label','status'],{label:checkpointText('label'),status:{type:'string',enum:['todo','active','done','blocked']},evidence:checkpointText('evidence')})},
 checks:{type:'array',maxItems:6,items:S}
}
const fileVersion=/^[a-f0-9]{64}$/
const editBatchId=/^[a-zA-Z0-9][a-zA-Z0-9_-]{7,79}$/
const patchPosition={startLine:count,startColumn:count,expectedMatchCount:{type:'integer',minimum:2,maximum:20}}
const literalSchema={type:'string',maxLength:editLimits.literalBytes}
const exactEditFields={find:literalSchema,replace:literalSchema,...patchPosition}
const exactPatch=contract(['path','version','find','replace'],{path:S,version:S,...exactEditFields})
const exactEdit=contract(['find','replace'],exactEditFields)
const range=contract(['startLine','endLine'],{startLine:count,endLine:count,startColumn:count})
const selectors=Object.keys(patchPosition)
const selections={type:'array',minItems:1,maxItems:5,items:S}
const sourceKind={type:'string',enum:['any','repo','folder']}
const runtimeNode={type:'string',pattern:'^(?:auto|[0-9]{1,3}\\.[0-9]{1,3}\\.[0-9]{1,3})$'}
const ownerGitSyncTools=new Set(['fetchWorkbenchGitUpstream','fastForwardWorkbenchGitUpstream'])
const ownerCandidateTools=new Set(['getWorkbenchCandidateRuntime','selectWorkbenchCandidateRuntime','startWorkbenchCandidateApp','inspectWorkbenchCandidateApp','stopWorkbenchCandidateApp','checkWorkbenchCandidateHttp'])

const syncSchema=contract(['sourceId','expectedHead','expectedRemoteHead'],{sourceId:S,expectedHead:{type:'string',pattern:'^[a-f0-9]{40}$'},expectedRemoteHead:{type:'string',pattern:'^[a-f0-9]{40}$'}})
const queueName='requestWorkbenchSourceActivation'
const revokeName='revokeWorkbenchSources'
const names={
 discoverWorkbenchSources:{description:'Find Office folders or Git checkouts by exact name without opening their contents.',inputSchema:contract(['name'],{name:S,kind:sourceKind})},
 [queueName]:{description:'Request activation of up to five Office repositories or folders by name or path.',inputSchema:contract([],{names:selections,paths:selections})},
 getWorkbenchSourceActivationStatus:{description:'Return the state and source IDs for an exact activation receipt.',inputSchema:contract(['activationId'],{activationId:S})},
 [revokeName]:{description:'Revoke the specified dynamic source activations. Leaves project files intact.',inputSchema:contract(['sourceIds'],{sourceIds:{type:'array',minItems:1,maxItems:5,items:S}})},
 getWorkbenchStatus:{description:'List active Office sources and the Mastermind server version.',inputSchema:contract([],{})},
 resolveWorkbenchRepository:{description:'Resolve a folder or repository name or exact path to a source ID or matching candidates.',inputSchema:contract(['name'],{name:S})},
 readWorkbenchContext:{...dispatch.readWorkbenchContext,description:'Read, list, or search ordinary project text in the specified source.'},
 readWorkbenchFileRanges:{description:'Read numbered windows from one file with its exact version, total lines and next positions. Columns are one-based UTF-16 offsets.',inputSchema:contract(['sourceId','path','ranges'],{sourceId:S,path:S,version:S,ranges:{type:'array',minItems:1,maxItems:4,items:range}})},
 getWorkbenchProjectContext:{description:'Return the project name, branch, HEAD, package runtime and selected stack versions.',inputSchema:contract(['sourceId'],{sourceId:S})},
 getWorkbenchGoal:{description:'Return an exact project checkpoint, open steps and current check receipts by source and goal ID.',inputSchema:contract(['sourceId','goalId'],{sourceId:S,goalId:S})},
 resumeWorkbenchGoal:{description:'Return project context, recent package checks, and any specified goal, files, job diagnostics or patch batch receipt.',inputSchema:contract(['sourceId'],{sourceId:S,goalId:S,paths:{type:'array',minItems:1,maxItems:4,items:S},runIds:{type:'array',minItems:1,maxItems:3,items:S},batchId:S})},
 saveWorkbenchGoal:{description:'Create or update a project checkpoint with multiline goals, plan, acceptance criteria and check receipts. Does not modify project files or launch jobs.',inputSchema:contract(['sourceId','objective','acceptance','limits','status','steps'],goalFields)},
 listWorkbenchProjectChecks:{description:'List up to six recent package checks matching the current source, HEAD and script manifest. Historical results do not prove the current working tree passes.',inputSchema:contract(['sourceId'],{sourceId:S})},
 getWorkbenchCandidateRuntime:{description:'List installed Node and npm versions and the effective selection for an isolated candidate.',inputSchema:contract(['sourceId'],{sourceId:S})},
 selectWorkbenchCandidateRuntime:{description:'Select an exact installed Node version for a candidate or use auto. Reinstall dependencies when changing runtimes.',inputSchema:contract(['sourceId','nodeVersion'],{sourceId:S,nodeVersion:runtimeNode})},
 startWorkbenchCandidateApp:{description:'Start an exact clean candidate. A sealed Next build uses private HTTP evidence only. The optional public-site preview requires an explicitly configured parent repository and a verified sealed build. Does not publish or deploy.',inputSchema:contract(['sourceId','candidateCommit'],{sourceId:S,candidateCommit:{type:'string',pattern:'^[a-f0-9]{40}$'},buildRunId:S,runtimeProfile:{type:'string',enum:[PROCHAT_PUBLIC_SITE_PROFILE]}})},
 inspectWorkbenchCandidateApp:{description:'Inspect process and local listener state for one candidate app session.',inputSchema:contract(['sourceId','runtimeId'],{sourceId:S,runtimeId:{type:'string',pattern:'^[a-f0-9-]{36}$'}})},
 checkWorkbenchCandidateHttp:{description:'Record response status, content type category, and byte count for an owned isolated candidate app route. Does not run a browser, follow redirects, or return response contents.',inputSchema:contract(['sourceId','runtimeId','route'],{sourceId:S,runtimeId:{type:'string',pattern:'^[a-f0-9-]{36}$'},route:{type:'string',maxLength:180}})},
 stopWorkbenchCandidateApp:{description:'Stop and clean up one exact candidate app session. Does not change project files.',inputSchema:contract(['sourceId','runtimeId'],{sourceId:S,runtimeId:{type:'string',pattern:'^[a-f0-9-]{36}$'}})},
 listWorkbenchBuildScripts:{description:'List package script names and the manifest version in a repository or package subdirectory.',inputSchema:contract(['sourceId'],{sourceId:S,packageDir:S})},
 runWorkbenchBuild:{description:'Run one offline package script. Returns its final result if ready within a short wait, or its job ID and running state.',inputSchema:contract(['sourceId','task'],{sourceId:S,task:S,packageDir:S,manifestVersion:S,sealNextStandalone:{type:'boolean'}})},
 getWorkbenchBuildStatus:{description:'Return the exact Office job state and diagnostic output. Briefly waits for queued or running jobs.',inputSchema:contract(['sourceId','runId'],{sourceId:S,runId:S})},
 cancelWorkbenchBuild:{description:'Request cancellation of an exact Office job. Does not revert files.',inputSchema:contract(['sourceId','runId'],{sourceId:S,runId:S})},
 planWorkbenchDeployment:{description:'Return preflight information for an existing manual GitHub workflow and immutable release. Does not dispatch.',inputSchema:contract(['sourceId','workflow','tag','commitSha'],{sourceId:S,workflow:S,tag:S,commitSha:S})},
 deployWorkbenchRelease:{description:'Dispatch a specified immutable release to the configured GitHub production workflow. May change the live service.',inputSchema:contract(['sourceId','workflow','tag','commitSha'],{sourceId:S,workflow:S,tag:S,commitSha:S})},
 getWorkbenchDeploymentStatus:{description:'Return the state of an exact deployment receipt, not live service health.',inputSchema:contract(['sourceId','deploymentId'],{sourceId:S,deploymentId:S})},
 trackWorkbenchPushWorkflow:{description:'Return the run of an existing push-triggered workflow for an exact commit.',inputSchema:contract(['sourceId','workflow','commitSha'],{sourceId:S,workflow:S,commitSha:S})},
 findBrainCapabilities:{description:'Search the tracked Brain catalog for tools and runbooks.',inputSchema:contract(['query'],{query:S})},
 fetchWorkbenchGitUpstream:{description:'Fetch the configured GitHub upstream at an exact expected commit into a private Git ref. Does not change the checked-out branch.',inputSchema:syncSchema},
 fastForwardWorkbenchGitUpstream:{description:'Advance the checked-out branch to its exact fetched upstream commit if Git can fast-forward it.',inputSchema:syncSchema},
 getWorkbenchGitStatus:{description:'Return bounded working-tree, staging, upstream, local and remote-tracking branch, and linked worktree inventory without fetching.',inputSchema:contract(['sourceId'],{sourceId:S})},
 inspectWorkbenchGit:{description:'Inspect Git metadata without changing refs. For file_delta supply a literal path and two exact local commit SHAs; optional leftRef and rightRef select local evidence anchors (default HEAD). For changed_paths supply two exact local commit SHAs and optionally a literal pathPrefix. Returns visible paths, exact available blob IDs and withheld flags. Continue until pageComplete by using the returned nextOffset and inventoryDigest. For retirement, first list worktrees, then use exactly sourceId, mode: retirement, worktreePath, and retainedRevision (legacy: right instead, never both). Do not send limit, branch, left, or other fields with retirement.',inputSchema:contract(['sourceId','mode'],{sourceId:S,
  mode:{type:'string',enum:['stashes','worktrees','compare','file_delta','changed_paths','remote_refs','retirement'],description:'stashes: optional limit. worktrees: optional worktreePath or limit. compare: requires left and right, optional limit. file_delta: requires left, right, and path; optional leftRef, rightRef, offset, and limit. changed_paths: requires exact left and right SHAs; optional leftRef, rightRef, pathPrefix, and limit. Use offset with inventoryDigest to continue. remote_refs: optional branch and limit. retirement: requires worktreePath and retainedRevision (legacy alias right instead).'},
  left:{...S,description:'Left revision for compare or exact left commit SHA for file_delta or changed_paths.'},
  right:{...S,description:'Right revision for compare or exact right commit SHA for file_delta or changed_paths; also accepted as an alternative to retainedRevision for legacy retirement calls.'},
  path:{...S,description:'One literal ordinary project path for file_delta.'},
  leftRef:{...S,description:'Exact locally available evidence ref for the left revision; default HEAD.'},
  rightRef:{...S,description:'Exact locally available evidence ref for the right revision; default HEAD.'},
  offset:{type:'integer',minimum:0,description:'Diff-line offset for file_delta or visible-row offset for changed_paths.'},
  pathPrefix:{...S,description:'changed_paths only: one exact approved repository-relative file or directory; no glob.'},
  inventoryDigest:{type:'string',pattern:'^[a-f0-9]{64}$',description:'changed_paths only: exact digest returned by the first page, required with a nonzero offset.'},
  retainedRevision:{...S,description:'Retirement only: the revision kept after a potential retirement, specified as HEAD, a full commit SHA or a full refs/heads, refs/remotes or refs/tags ref. Do not combine with right.'},
  worktreePath:{...S,description:'Exact registered absolute path from worktrees mode. Required for retirement, optional for worktrees.'},
  branch:{...S,description:'Optional literal branch name, remote_refs only.'},limit:{...count,description:'Not used with retirement or an exact worktreePath.'}})},
 inspectWorkbenchArtifact:{description:'Read numbered excerpts of committed workflow files or selected entries from a large npm lockfile.',inputSchema:contract(['sourceId','mode','path'],{sourceId:S,mode:{type:'string',enum:['workflow','lockfile']},path:S,revision:S,startLine:count,endLine:count,packages:{type:'array',minItems:1,maxItems:15,items:S},offset:{type:'integer',minimum:0},limit:count})},
 createWorkbenchCandidate:{description:'Create an isolated local checkout from the exact current commit of an active repository. No origin is configured.',inputSchema:contract(['sourceId','baseCommit'],{sourceId:S,baseCommit:S})},
 installWorkbenchCandidateDependencies:{description:'Run a fixed lockfile-based npm install in an isolated candidate without package scripts. Network mode uses the public npm registry.',inputSchema:contract(['sourceId'],{sourceId:S,network:{type:'boolean'}})},
 generateWorkbenchCandidatePrisma:{description:'Generate a Prisma client from a tracked candidate schema and matching engine artifacts. Does not connect to a database.',inputSchema:contract(['sourceId'],{sourceId:S,schemaPath:S,network:{type:'boolean'}})},
 requestWorkbenchCandidateIntegration:{description:'Queue exact scoped changes from a candidate for a new local review branch. Does not check out, push, or deploy.',inputSchema:contract(['sourceId','candidateSourceId','candidateCommit','expectedParentHead','reviewBranch','paths'],{sourceId:S,candidateSourceId:S,candidateCommit:S,expectedParentHead:S,reviewBranch:S,paths:{type:'array',minItems:1,maxItems:12,items:S}})},
 getWorkbenchCandidateIntegrationStatus:{description:'Read the exact receipt for a candidate integration into the parent repository.',inputSchema:contract(['sourceId','integrationId'],{sourceId:S,integrationId:S})},
 commitWorkbenchChanges:{description:'Commit the listed paths locally. Rename entries use both paths. Does not push.',inputSchema:contract(['sourceId','paths','message'],{sourceId:S,paths:selections,message:S})},
 pushWorkbenchCommit:{description:'Push an exact Mastermind-created commit to its original configured GitHub branch. Does not force-push.',inputSchema:contract(['sourceId','commitSha','branch'],{sourceId:S,commitSha:S,branch:S})},
 requestWorkbenchEdit:{description:'Queue a UTF-8 creation or up to five exact replacements in one version-bound file. Each text field supports up to 16 KiB UTF-8; combined replacement inputs support up to 32 KiB. Does not commit, push or deploy.',inputSchema:contract(['sourceId','path','changeType'],{sourceId:S,path:S,changeType:{enum:['patch','create']},version:S,content:{type:'string',maxLength:editLimits.createBytes},...exactEditFields,patches:{type:'array',minItems:1,maxItems:5,items:exactEdit}})},
 applyWorkbenchPatchBatch:{description:'Apply up to five exact version-bound patches to distinct files in one source. Stops at the first rejection and records per-file outcomes. Does not commit, push or deploy.',inputSchema:contract(['sourceId','batchId','head','edits'],{sourceId:S,batchId:S,head:S,edits:{type:'array',minItems:2,maxItems:5,items:exactPatch}})},
 moveWorkbenchFile:{description:'Move one file within a project to a vacant path using the source version. Does not stage changes.',inputSchema:contract(['sourceId','path','destination','version'],{sourceId:S,path:S,destination:S,version:S})},
 deleteWorkbenchFile:{description:'Remove one file using its current version and retain a private recovery copy.',inputSchema:contract(['sourceId','path','version'],{sourceId:S,path:S,version:S})},
 getWorkbenchEditStatus:{description:'Return the state and readback verification of an exact edit receipt.',inputSchema:contract(['sourceId','editId'],{sourceId:S,editId:S})}
}
export function buildChatTools({projects=installedProjects,approval=approve,grantFile=path.join(state,'chat-sources.json'),policyFile=path.join(state,'chat-policy.json'),pinnedOriginFile=path.join(state,'chat-pinned-origins.json'),ownerChat=false,gitOptions={},buildOptions={},deploymentOptions={},syncOptions={},goalOptions={},editBatchDir=state,candidateParent=path.join(operatorConfig().repositoryRoot,'Mastermind-candidates'),identify=identifySource,mindStartupRoot=null,discover=(name,kind)=>scan('resolve',name,kind)}={}){
 const pinned=new Map(projects.map(p=>[p.id,{...p,kind:p.kind??'repo',identity:projectRoot(p.root)}]))
 // A different activation ID, descendant folder or linked worktree must not
 // make the installed control-plane repository writable.
 const selfRoots=[...pinned.values()].filter(p=>p.readmeOnly)
 function commonGit(root){
  return fs.realpathSync(git(root,['rev-parse','--path-format=absolute','--git-common-dir']).trim())
 }
 const selfGit=new Set(selfRoots.filter(p=>p.kind==='repo'&&fs.existsSync(path.join(p.root,'.git'))).map(p=>commonGit(p.root)))
 const selfDescendant=root=>typeof root==='string'&&selfRoots.some(p=>root.startsWith(p.root+'/'))
 function linkedSelf(root,kind){
  if(kind!=='repo'||!selfGit.size)return false
  try{
   const marker=fs.lstatSync(path.join(root,'.git'),{throwIfNoEntry:false})
   return !!marker&&(marker.isSymbolicLink()||marker.isFile()&&selfGit.has(commonGit(root)))
  }catch{return true}
 }
 function protect(r){
  if(selfDescendant(r.root))throw Error('Control-plane subfolders are not separate Mastermind sources.')
  return r.readmeOnly||selfRoots.some(p=>p.root===r.root)||linkedSelf(r.root,r.kind)?{...r,readmeOnly:true}:r
 }

 const added=()=>readState(grantFile,{})
 if(ownerChat){
  for(const [id,p] of pinned){
   const origins=readState(pinnedOriginFile,{})
   if(!Object.hasOwn(origins,id)){
    origins[id]={device:p.identity.device,inode:p.identity.inode,githubOrigin:discoverGithub(p)}
    save(pinnedOriginFile,origins)
   }
   const stored=origins[id]
   if(stored.device===p.identity.device&&stored.inode===p.identity.inode)p.githubOrigin=stored.githubOrigin
  }
  const sources=added()
  let changed=false
  for(const r of Object.values(sources)){
   if(Object.hasOwn(r,'githubOrigin'))continue
   try{
    const id=identify(r.root,r.kind)
    if(id.device!==r.identity.device||id.inode!==r.identity.inode)continue
    r.githubOrigin=discoverGithub(r)
    changed=true
   }catch{/* Stale grants remain unavailable. */}
  }
  if(changed)save(grantFile,sources)
 }
 const inOperatorScope=r=>typeof r?.root==='string'&&r.root.startsWith(operatorConfig().repositoryRoot+'/')
 const all=()=>[...pinned.values(),...Object.values(added())].filter(r=>inOperatorScope(r)&&!selfDescendant(r.root))
 const find=id=>{
  const grants=added()
  const p=pinned.get(id)??(typeof id==='string'&&Object.hasOwn(grants,id)?grants[id]:null)
  if(!p||!inOperatorScope(p))throw Error('Repository is not in the owner-approved list.')
  const now=p.identity.topLevelOnly?identify(p.root,'folder'):projectRoot(p.root)
  if(now.device!==p.identity.device||now.inode!==p.identity.inode)throw Error('Repository identity changed; owner must reconnect it.')
  return protect(p)
 }
 const exactMindRead=(r,p)=>r.kind==='repo'&&!r.readmeOnly&&!r.identity.topLevelOnly&&r.root===mindStartupRoot&&mindStartupReads.has(p)
 const exactMindPatch=(r,p)=>exactMindRead(r,p)&&mindStartupEdits.has(p)
 const allowed=(r,p,allowMissingParents=false)=>safePath(p)&&(!r.identity.topLevelOnly||!p.includes('/'))&&
  (!r.readmeOnly||p==='README.md')&&boundPath(r.root,p,{allowMissingParents,allowRepositorySystemPath:exactMindRead(r,p)})
 const tracked=(r,paths)=>new Set(git(r.root,['--literal-pathspecs','ls-files','--cached','-z','--',...paths]).split('\0').filter(Boolean))
 const exactFiles=(r,paths)=>{
  const candidates=paths.filter(p=>allowed(r,p,true))
  if(!candidates.length)return new Set()
  // The paths are already checked exact leaves; never enumerate untracked trees here.
  const leaves=candidates.filter(p=>{try{return !fs.lstatSync(path.join(r.root,p)).isDirectory()}catch{return true}})
  if(!leaves.length)return new Set()
  return new Set(git(r.root,['--literal-pathspecs','ls-files','--cached','--others','--exclude-standard','-z','--',...leaves]).split('\0').filter(p=>leaves.includes(p)))
 }
 const projectFiles=r=>new Set(git(r.root,['ls-files','--cached','--others','--exclude-standard','-z','--','.',':(top,exclude,glob).mastermind-npm-stage-*/**']).split('\0').filter(Boolean))
 const canWrite=(r,p,allowMissingParents=false)=>!r.readmeOnly&&!r.identity.topLevelOnly&&safePath(p)&&boundPath(r.root,p,{allowMissingParents})&&writeWithinControlBoundary(r.root,p,writeBlocked)&&policyPath(r.root,p)
 const denied=(action='read')=>new PathAccessError('path_scope_denied',action==='read'?'This path is not in the approved project scope.':'This path is not in the approved edit scope.')
 function ignoreCheck(r,p){
  try{git(r.root,['check-ignore','-q','--','./'+p]);return true}
  catch(e){if(e.status===1)return false;throw new PathAccessError('path_status_unavailable','Unable to verify Git ignore rules.')}
 }
 function authorize(r,p,action,files,mindTracked){
  if(!allowed(r,p,true))throw denied(action)
  if(action!=='read'&&!(action==='patch'&&exactMindPatch(r,p))&&!canWrite(r,p,action==='create'))throw denied(action)
  if(r.kind==='repo'&&(action==='create'||!files.has(p))&&ignoreCheck(r,p))
   throw new PathAccessError('path_git_ignored','This path is ignored by Git.',p)
  if(action==='create'){
   if(!canWrite(r,p))throw denied(action)
   return
  }
  let info
  try{info=fs.lstatSync(path.join(r.root,p))}
  catch(e){
   if(e.code==='ENOENT')throw new PathAccessError('path_not_found','This file is missing from the active checkout.',p)
   throw new PathAccessError('path_status_unavailable','Unable to verify the file in the active checkout.')
  }
  if(!info.isFile()||info.isSymbolicLink()||info.nlink!==1||(files&&!files.has(p))||(mindTracked&&!mindTracked.has(p)))throw denied(action)
 }
 const readGitignore=r=>{
  if(r.kind!=='repo'||r.readmeOnly||r.identity.topLevelOnly||
     !/^100644 [a-f0-9]{40,64} 0\t\.gitignore\n?$/u.test(git(r.root,['--literal-pathspecs','ls-files','--stage','--','.gitignore'])))
   throw denied()
  const x=readWorkbenchText(path.join(r.root,'.gitignore'))
  // Read only ordinary tracked root .gitignore; keep the hidden-file write protection.
  let inKey=false
  const safe=x.text.split('\n').map(l=>{
   if(/-----BEGIN [^-]*PRIVATE KEY-----/.test(l))inKey=true
   if(inKey){if(/-----END [^-]*PRIVATE KEY-----/.test(l))inKey=false;return '[possible credential removed]'}
   return /Bearer\s+\S+|(?:token|secret|password|credential|api[_-]?key)\s*[:=]|https?:\/\/[^/\s]+@|\b(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AKIA|ASIA)[A-Za-z0-9_-]{10,}/i.test(l)?'[possible credential removed]':l
  }).join('\n')
  return {path:'.gitignore',version:x.hash,content:safe}
 }
 const automatic=r=>{
  if(ownerChat)return !r.readmeOnly&&!r.identity.topLevelOnly
  const policy=readState(policyFile,{})
  const entry=Object.hasOwn(policy,r.id)?policy[r.id]:null
  return entry?.mode==='auto_scoped'&&entry.root===r.root&&entry.device===r.identity.device&&entry.inode===r.identity.inode
 }
 const router=createRouter({
  approval,allowAuto:false,scopedApproval:(id,review,perform,ask,filePath)=>{
   const r=find(id)
   if(automatic(r)&&!exactMindPatch(r,filePath))return perform()
   if(review.length>2200)throw new EditTextError({reasonCode:'edit_review_too_large',field:'review',actualCharacters:review.length,maxCharacters:2200},'The exact review is too large for one local approval. Split the changes.')
   return ask(review,perform)
  },resolveSource:id=>find(id).root,
  listFiles:id=>{const r=find(id);return r.kind==='repo'?[...projectFiles(r)]:scan('list',r.root)},
  filterFiles:(id,paths)=>{
   const r=find(id)
   const mindTracked=paths.some(p=>exactMindRead(r,p))?tracked(r,paths.filter(p=>exactMindRead(r,p))):null
   return paths.filter(p=>allowed(r,p)&&(!exactMindRead(r,p)||mindTracked.has(p)))
  },
  authorizePaths:(id,paths,action)=>{
   const r=find(id)
   if(!Array.isArray(paths)||!paths.length||paths.length>12)throw Error('Choose a bounded list of paths.')
   const files=r.kind==='repo'?exactFiles(r,paths):null
   const mindTracked=paths.some(p=>exactMindRead(r,p))?tracked(r,paths.filter(p=>exactMindRead(r,p))):null
   for(const p of paths)authorize(r,p,action,files,exactMindRead(r,p)?mindTracked:null)
  }
 })
 const gitTools=buildGitTools({find,canWrite,canReviewProtected:(r,p)=>exactMindPatch(r,p)&&allowed(r,p),router,approval,automatic,ownerChat,...gitOptions})
 const builds=buildJobTools(find,buildOptions)
 const appRuntimes=createAppRuntimeTools({find,candidateParent,
  authorizeRuntimeProfile:(candidate,profile)=>profile===PROCHAT_PUBLIC_SITE_PROFILE&&
   admitsProChatPublicSite(candidate,{find,isPinned:id=>pinned.has(id),discoverOrigin:discoverGithub,preview:operatorConfig().preview}),
  materializeStandalone:(candidate,args,runtime,workspace)=>openSealedStandalone(candidate,args.candidateCommit,args.buildRunId,builds.rawExact({sourceId:candidate.id,runId:args.buildRunId}),runtime,workspace,{proofDir:buildOptions.runtimeState}),
  resolveRuntime:({sourceId})=>{
   const candidate=find(sourceId)
   const {runtimeState,available}=buildOptions
   const runtime=candidateRuntime(candidate,{runtimeState,available})
   assertCandidateRuntimeDependencies(candidate,runtime,{runtimeState})
   return runtime
  }})
 const withinMind=root=>root.startsWith(mindStartupRoot+'/')
 const gitSync=buildGitSyncTools({
  ...syncOptions,find,canWrite,
  canSynchronize:r=>ownerChat&&automatic(r)&&!r.candidate&&r.root!==mindStartupRoot&&!withinMind(r.root),
  beforeApply:()=>builds.assertIdle()
 })
 const goals=goalTools(find,builds.view,goalOptions)
 const deployments=deploymentTools(find,deploymentOptions)
 let gitBusy=false
 let batchBusy=false
 const liveBatches=new Set()
 const jobs=new Map()
 const integrations=new Map()
 const activations=new Map()
 const activationReceipts=new Map()
 function verifiedActivation(sources){
  const activationId=randomUUID(),when=Date.now()
  retain(activationReceipts)
  if(activationReceipts.size>=100)activationReceipts.delete(activationReceipts.keys().next().value)
  const result={activationId,status:'activated',sources,when}
  activationReceipts.set(activationId,result)
  return {...result}
 }
 const descriptor=raw=>{const r=protect(raw);return {sourceId:r.id,name:r.name,kind:r.kind,readOnly:!!r.readmeOnly||!!r.identity.topLevelOnly,macApproval:!automatic(r),...(r.identity.topLevelOnly?{scope:'Top-level text only; activate subfolders separately.'}:{})}}
 function retain(map){
  for(const [id,j] of map)if(j.status!=='pending'&&Date.now()-j.when>900000)map.delete(id)
 }
 function dialogAvailable(){
  retain(jobs);retain(activations)
  if(gitBusy||batchBusy)throw new OperationPolicyError('source_mutation_busy','A Git or patch operation is already in progress.','Wait for the current operation and check its result before retrying.')
  if([...jobs.values(),...activations.values()].some(j=>j.status==='pending'))
   throw new OperationPolicyError('office_approval_pending','An Office approval is already pending.','Read the pending activation or edit receipt and resolve it first.')
  if(jobs.size>=100||activations.size>=100)throw new OperationPolicyError('receipt_capacity','The Office receipt queue is full.','Check existing receipts and wait for completed receipts to expire.')
 }
 function preflightEdit(r,a){
   if(!['create','patch'].includes(a.changeType))throw denied()
   const files=r.kind==='repo'?exactFiles(r,[a.path]):null
   authorize(r,a.path,a.changeType,files,exactMindRead(r,a.path)?tracked(r,[a.path]):null)
   const {version}=a
   if(a.changeType==='patch'){
    if(typeof version!=='string'||!fileVersion.test(version))throw Error('Read the file first and supply its exact returned version.')
    const {text:source,hash:currentVersion}=readWorkbenchText(projectPath(r.root,a.path))
    if(currentVersion!==version)return {result:{sourceId:a.sourceId,path:a.path,status:'not_applied',reasonCode:'stale_version',currentVersion,verified:false}}
    if(a.content!==undefined)throw Error('Creation content is not a patch field.')
    if(a.patches!==undefined&&['find','replace',...selectors].some(k=>a[k]!==undefined))throw Error('Choose a single replacement or a same-file patch list.')
    const specs=normalizeExactPatches(a.patches??[{find:a.find,replace:a.replace,...Object.fromEntries(selectors.filter(k=>a[k]!==undefined).map(k=>[k,a[k]]))}])
    const plan=planExactPatches(source,specs)
    if(plan.error){
     const candidates=[...new Set((plan.error.candidates??[]).map(c=>c.line))].slice(0,4)
     const totalLines=source.split('\n').length-(source.endsWith('\n')?1:0)
     return {result:{sourceId:a.sourceId,path:a.path,status:'not_applied',currentVersion,...plan.error,verified:false,
      ...(candidates.length?{recovery:{path:a.path,version:currentVersion,ranges:candidates.map(line=>({startLine:Math.max(1,line-2),endLine:Math.min(totalLines,line+2)}))}}:{})}}
    }
    return {specs}
   }
   if(['version','find','replace','patches',...selectors].some(k=>a[k]!==undefined))throw Error('Patch fields are not accepted for file creation.')
   return {creation:normalizeEditCreation(a.content)}
 }
 function openEditBatch(r,batchId){
  if(typeof batchId!=='string'||!editBatchId.test(batchId))throw Error('Use an exact batch ID of 8 to 80 letters, digits, hyphens or underscores.')
  const file=path.join(editBatchDir,'chat-edit-batch-'+sha(JSON.stringify([r.id,batchId]))+'.json')
  const record=readState(file,null)
  if(record&&(record.sourceId!==r.id||record.device!==r.identity.device||record.inode!==r.identity.inode))throw Error('No batch receipt for this exact source.')
  return {file,record}
 }
 function batchView(record,file){
  const {fingerprint,device,inode,...data}=record
  const interrupted=data.status==='running'&&!liveBatches.has(file)
  return {...data,status:interrupted?'interrupted':data.status,
   verified:data.status==='completed'&&data.files.every(f=>f.verified===true),
   remainingPaths:data.files.filter(f=>f.status==='not_started').map(f=>f.path),
   unverifiedPaths:data.files.filter(f=>f.verified!==true).map(f=>f.path)}
 }
 async function runEditBatch(a){
  const r=find(a.sourceId)
  if(r.kind!=='repo'||!automatic(r)||r.readmeOnly||r.identity.topLevelOnly)throw Error('Batch patching is unavailable for this source. Individual scoped edits are supported separately.')
  if(typeof a.head!=='string'||!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(a.head)||!Array.isArray(a.edits)||a.edits.length<2||a.edits.length>5)throw Error('Supply the exact Git HEAD and two to five independent patches.')
  let edits
  try{
   const specs=normalizeExactPatches(a.edits.map(e=>{
    noExtra(e,['path','version','find','replace'],selectors)
    if(!safePath(e.path)||typeof e.version!=='string'||!fileVersion.test(e.version))throw Error('Each patch needs an exact path and file version.')
    const {path:_p,version:_v,...f}=e
    return f
   }))
   edits=a.edits.map((e,i)=>({path:e.path,version:e.version,...specs[i]}))
  }catch(e){
   if(!(e instanceof EditTextError))throw e
   return {sourceId:a.sourceId,batchId:a.batchId,status:'not_applied',verified:false,...e.details}
  }
  if(new Set(edits.map(e=>e.path)).size!==edits.length)throw Error('Use distinct paths for independent patches.')
  if(edits.some(e=>exactMindPatch(r,e.path)))throw new PathAccessError('path_manual_approval_required','This file requires an individual edit review on Office.')
  const fingerprint=sha(JSON.stringify([a.head,edits]))
  const {file,record:prior}=openEditBatch(r,a.batchId)
  if(prior){
   if(prior.fingerprint!==fingerprint)throw Error('This batch ID is already bound to different inputs.')
   return batchView(prior,file)
  }
  dialogAvailable()
  const checkHead=()=>{
   if(!automatic(find(a.sourceId))||git(r.root,['rev-parse','HEAD']).trim()!==a.head)throw Error('The active source policy or Git HEAD changed.')
  }
  checkHead()
  const record={batchId:a.batchId,sourceId:a.sourceId,head:a.head,device:r.identity.device,inode:r.identity.inode,
   fingerprint,status:'running',createdAt:new Date().toISOString(),files:edits.map(e=>({path:e.path,status:'not_started',verified:false}))}
  const scoped=edits.map(e=>({...e,sourceId:a.sourceId,changeType:'patch'}))
  const stopped=(i,result)=>{
   record.status='stopped'
   record.files[i]={...record.files[i],...result,status:'not_applied',verified:false}
   save(file,record)
   return batchView(record,file)
  }
  const rejected=e=>({reasonCode:'patch_rejected',reason:e instanceof Error?e.message:'Patch could not be verified.'})
  batchBusy=true
  liveBatches.add(file)
  try{
   for(let i=0;i<scoped.length;i++){
    let failure
    try{const edit=preflightEdit(r,scoped[i]);failure=edit.result;scoped[i].specs=edit.specs}catch(e){failure=rejected(e)}
    if(failure)return stopped(i,failure)
   }
   for(let i=0;i<scoped.length;i++){
    const {sourceId,path,changeType,version:expectedFileVersion,specs}=scoped[i]
    // Persist the in-flight path before attempting any write; an interrupted batch is never replayed.
    record.files[i].status='in_flight'
    save(file,record)
    let result
    try{checkHead();result=await router('applyWorkbenchFileChange',{sourceId,path,changeType},{expectedFileVersion,exactPatches:specs})}catch(e){
     record.files[i]={...record.files[i],...rejected(e),status:'inspect_required',verified:false}
     record.status='stopped'
     save(file,record)
     return batchView(record,file)
    }
    if(!result.verified)return stopped(i,result)
    record.files[i]={...result,status:'applied'}
    save(file,record)
   }
   record.status='completed'
   save(file,record)
   return batchView(record,file)
  }finally{batchBusy=false;liveBatches.delete(file)}
 }
 const candidateKind=name=>/\s+repo(?:sitory)?$/i.test(name.trim())?'repo':/\s+folder$/i.test(name.trim())?'folder':'any'
 async function resolveName(name,kind='any'){
  if(typeof name!=='string'||!name.trim()||name.length>1200||/[\x00-\x1f]/.test(name))throw Error('Use an ordinary repository or folder name.')
  if(!['any','repo','folder'].includes(kind))throw Error('Choose repo, folder, or any.')
  if(kind==='any')kind=candidateKind(name)
  const q=label(name)
  const known=all().filter(r=>(kind==='any'||r.kind===kind)&&(r.root===name||r.id===q||r.aliases.some(alias=>label(alias)===q)))
  const matches=[]
  for(const hit of known){try{const r=find(hit.id);matches.push({path:r.root,kind:r.kind,requiresApproval:false,source:descriptor(r)})}catch{}}
  if(matches.length)return {matches,truncated:false}
  if(name.startsWith('/')){
   if(selfDescendant(name))throw Error('Control-plane subfolders are not separate Mastermind sources.')
   const root=identify(name,kind)
   return {matches:[{path:root.root,kind:root.kind,requiresApproval:true}],truncated:false}
  }
  if(name.length>120)throw Error('Use a shorter folder or repo name.')
  const found=await discover(name,kind)
  return {...found,matches:found.matches.filter(hit=>!selfDescendant(hit.path))}
 }
 const call=async(name,args,operationPhase=()=>{})=>{
  const a=args??{}
  if(ownerCandidateTools.has(name)){
   if(!ownerChat)throw Error('Candidate runtime tools are not available in this connection.')
   if(name==='checkWorkbenchCandidateHttp'){noExtra(a,['sourceId','runtimeId','route']);return appRuntimes.checkHttp(a)}
   if(name==='stopWorkbenchCandidateApp'){noExtra(a,['sourceId','runtimeId']);return appRuntimes.stop(a)}
   if(name==='inspectWorkbenchCandidateApp'){noExtra(a,['sourceId','runtimeId']);return appRuntimes.inspect(a)}
   const candidate=find(a.sourceId)
   if(candidate.readmeOnly||candidate.kind!=='repo'||!candidate.candidate||candidate.identity.topLevelOnly)
    throw Error('This action requires an isolated candidate, not an installed or ordinary repository.')
   if(name==='getWorkbenchCandidateRuntime'){noExtra(a,['sourceId']);return builds.runtime(a)}
   if(name==='selectWorkbenchCandidateRuntime'){
    noExtra(a,['sourceId','nodeVersion']);dialogAvailable()
    if(appRuntimes.hasActive(a.sourceId))throw Error('Stop this candidate’s app before selecting a different runtime.')
    return builds.setRuntime(a)
   }
   noExtra(a,['sourceId','candidateCommit'],['buildRunId','runtimeProfile']);dialogAvailable();return appRuntimes.start(a)
  }
  if(name==='getWorkbenchStatus'){
   noExtra(a,[]);return {connected:true,mastermindVersion:version,sources:all().map(descriptor),approval:ownerChat?'Office source policy and ChatGPT action authorization are separate. ChatGPT may confirm or block a request before it reaches Office.':'New sources require Office approval; scoped repo actions follow source policy.',authorization:{
    officeSourceFlags:'readOnly and macApproval describe Office source eligibility only.',
    connectorGate:'A ChatGPT or workspace refusal can occur before Mastermind receives a request.',
    connectorRemediation:'Check the selected Mastermind app, active workspace and any action confirmation. If the refusal persists, provide the chat link, tool name and time. Do not retry through a different route to bypass a decision.',
    originDiagnostics:'Office errors from tracked operations include a component, phase, reference and remediation.'
   }}
  }
  if(name==='discoverWorkbenchSources'||name==='resolveWorkbenchRepository'){
   noExtra(a,['name'],name==='discoverWorkbenchSources'?['kind']:[])
   const result=await resolveName(a.name,a.kind)
   if(result.matches.length===1&&result.matches[0].source)return result.matches[0].source
   if(!result.matches.length)throw Error('No matching approved source or candidate was found. Ask for the folder or repo name, optionally with its parent.')
   return {...result,status:'not_activated',needChoice:result.matches.length>1}
  }
  if(name===queueName){
   operationPhase('arguments')
   noExtra(a,[],['names','paths'])
   if(Object.hasOwn(a,'names')===Object.hasOwn(a,'paths'))throw Error('Provide either names or confirmed selection paths, not both.')
   const values=a.names??a.paths
   if(!Array.isArray(values)||values.length<1||values.length>5||new Set(values).size!==values.length)throw Error('Choose one to five distinct repo or folder names.')
   let paths=values
   if(a.names){
    operationPhase('resolve_name')
    const results=await Promise.all(values.map(async name=>({name,...await resolveName(name)})))
    if(results.some(r=>r.matches.length!==1||r.truncated))return {status:'needs_choice',results,instruction:'Ask which numbered candidate or which parent folder the owner means. No approval was requested.'}
    paths=results.map(r=>r.matches[0].path)
   }
   if(new Set(paths).size!==paths.length)throw Error('Some names refer to the same source; list it once.')
   operationPhase('source_eligibility')
   const existing=all()
   const targets=paths.map(p=>{
    if(typeof p==='string'&&selfDescendant(p))throw Error('Control-plane subfolders are not separate Mastermind sources.')
    const now=identify(p,'any')
    const registered=existing.find(r=>r.root===now.root)
    const id=registered?.id??sourceId(p)
    if(registered&&registered.identity.device===now.device&&registered.identity.inode===now.inode)return {entry:registered,already:true}
    if(registered&&pinned.has(id))throw Error('A built-in source changed identity; owner must reconnect it before use.')
    return {entry:{id,root:p,name:path.basename(p),aliases:[path.basename(p)],kind:now.kind,identity:now,githubOrigin:discoverGithub({root:p,kind:now.kind})}}
   })
   if(targets.every(x=>x.already))return verifiedActivation(targets.map(({entry})=>descriptor(find(entry.id))))
   operationPhase('approval_admission')
   dialogAvailable()
   const activate=()=>{
    const current=added()
    for(const {entry,already} of targets){
     const now=identify(entry.root,entry.kind)
     if(now.device!==entry.identity.device||now.inode!==entry.identity.inode)throw Error('A selected folder changed identity. Nothing activated.')
     if(already)find(entry.id)
     else if(discoverGithub(entry)!==entry.githubOrigin)throw Error('A configured GitHub origin changed. Nothing activated.')
    }
    const next={...current}
    for(const {entry,already} of targets)if(!already)next[entry.id]=entry
    if(Object.keys(next).length>120)throw Error('Revoke unused sources before adding more.')
    save(grantFile,next)
    return targets.map(x=>descriptor(find(x.entry.id)))
   }
   if(ownerChat){
    operationPhase('grant_apply')
    return verifiedActivation(activate())
   }
   const review=cleanText('Activate these exact Office sources for private Mastermind Chat access?\n\n'+targets.map(x=>x.entry.root+(x.entry.identity.topLevelOnly?' (top-level text only; read-only)':'')).join('\n')+
    '\n\nOrdinary text can be read. Any later file edit needs its own review. Approval persists until the source is revoked.',2200)
   const activationId=randomUUID(),job={activationId,status:'pending',when:Date.now()}
   activations.set(activationId,job)
   void Promise.resolve().then(()=>approval(review,activate)).then(sources=>Object.assign(job,{status:'activated',sources})).catch(e=>Object.assign(job,{status:'not_activated',reason:e.message}))
   return {...job}
  }
  if(name==='getWorkbenchSourceActivationStatus'){
   noExtra(a,['activationId']);retain(activations);retain(activationReceipts)
   const job=activations.get(a.activationId)??activationReceipts.get(a.activationId)
   if(!job)throw Error('No activation receipt found. Check the active source list before retrying.')
   return {...job}
  }
  if(name===revokeName){
   noExtra(a,['sourceIds'])
   if(!Array.isArray(a.sourceIds)||a.sourceIds.length<1||a.sourceIds.length>5||new Set(a.sourceIds).size!==a.sourceIds.length)throw Error('Choose one to five exact source IDs.')
   if([...activations.values()].some(j=>j.status==='pending'))throw Error('Finish the pending activation before revoking sources.')
   const next=added()
   if(a.sourceIds.some(id=>typeof id!=='string'||!Object.hasOwn(next,id)))throw Error('Only dynamically activated source IDs can be revoked.')
   for(const id of a.sourceIds)delete next[id]
   save(grantFile,next)
   return {revoked:a.sourceIds}
  }
  if(name==='readWorkbenchFileRanges'){
   noExtra(a,['sourceId','path','ranges'],['version']);const r=find(a.sourceId)
   if(a.path==='.gitignore'){
    const {path,version,content}=readGitignore(r)
    if(a.version!==undefined){if(!fileVersion.test(a.version??''))throw Error('Use an exact file version.');if(a.version!==version)return {sourceId:a.sourceId,path,status:'stale_version',version}}
    return {sourceId:a.sourceId,path,status:'ok',version,...fileRanges(content,a.ranges)}
   }
   return router(name,a)
  }
  if(name==='readWorkbenchContext'){
   const r=find(a.sourceId)
   if(a.mode==='read_paths'&&Array.isArray(a.paths)&&a.paths.includes('.gitignore')){
    noExtra(a,['sourceId','mode','paths'])
    if(a.paths.length<1||a.paths.length>12||new Set(a.paths).size!==a.paths.length)throw Error('Choose a bounded list of distinct paths.')
    const {path,version,content}=readGitignore(r),others=a.paths.filter(p=>p!==path)
    const files=others.length?(await router(name,{...a,paths:others})).files:[]
    const ignore={path,version,content:content.slice(0,12000),truncated:content.length>12000}
    return {sourceId:a.sourceId,files:a.paths.map(p=>p===path?ignore:files.find(f=>f.path===p))}
   }
   if(r.readmeOnly&&a.mode==='read_paths'&&a.maxBytesPerFile===8000){
    noExtra(a,['sourceId','mode','paths'],['maxBytesPerFile'])
    const {maxBytesPerFile,...rest}=a
    return router(name,rest)
   }
   return router(name,a)
  }
  if(name==='getWorkbenchProjectContext'){noExtra(a,['sourceId']);return {sourceId:a.sourceId,...projectContext(find(a.sourceId))}}
  if(name==='getWorkbenchGoal'){noExtra(a,['sourceId','goalId']);return goals.get(a)}
  if(name==='resumeWorkbenchGoal'){
   noExtra(a,['sourceId'],['goalId','paths','runIds','batchId'])
   const r=find(a.sourceId)
   const goal=a.goalId===undefined?{sourceId:a.sourceId,project:projectContext(r),phase:'no_checkpoint_selected'}:goals.get(a)
   const recent=builds.recent(a)
   const output={...goal,recentChecks:recent.checks,workingTreeVerified:false}
   if(a.paths!==undefined){
    if(!Array.isArray(a.paths)||a.paths.length<1||a.paths.length>4)throw Error('Choose one to four exact files.')
    output.files=(await router('readWorkbenchContext',{sourceId:a.sourceId,mode:'read_paths',paths:a.paths})).files
   }
   if(a.runIds!==undefined){
    if(!Array.isArray(a.runIds)||a.runIds.length<1||a.runIds.length>3||new Set(a.runIds).size!==a.runIds.length)throw Error('Choose one to three distinct job IDs.')
    output.diagnostics=a.runIds.map(runId=>{
     const j=builds.view({sourceId:a.sourceId,runId})
     return {...j,checkState:progressHint(j),
      ...(j.stdout!==undefined?{stdout:j.stdout.slice(-2000)}:{}),
      ...(j.stderr!==undefined?{stderr:j.stderr.slice(-2000)}:{})}
    })
   }
   if(a.batchId!==undefined){
    const {record,file}=openEditBatch(r,a.batchId)
    if(!record)throw Error('No batch receipt for this exact source.')
    output.editBatch=batchView(record,file)
   }
   return output
  }
  if(name==='saveWorkbenchGoal'){
   const required=names.saveWorkbenchGoal.inputSchema.required
   noExtra(a,required,Object.keys(goalFields).filter(k=>!required.includes(k)))
   try{return goals.write(a)}catch(e){
    if(!(e instanceof CheckpointInputError))throw e
    return {status:'not_saved',reasonCode:'invalid_checkpoint',issue:e.issue}
   }
  }
  if(name==='listWorkbenchProjectChecks'){noExtra(a,['sourceId']);return builds.recent(a)}
  if(name==='listWorkbenchBuildScripts'){noExtra(a,['sourceId'],['packageDir']);return builds.list(a)}
  if(name==='runWorkbenchBuild'){operationPhase('arguments');noExtra(a,['sourceId','task'],['packageDir','manifestVersion','sealNextStandalone']);
   if(a.sealNextStandalone!==undefined&&(!ownerChat||typeof a.sealNextStandalone!=='boolean'))throw Error('Sealed standalone builds are owner-only.');
   operationPhase('build_admission');dialogAvailable();const job=builds.start(a);operationPhase('build_status');return awaitBuild(()=>builds.view({sourceId:a.sourceId,runId:job.runId}))}
  if(name==='getWorkbenchBuildStatus'||name==='cancelWorkbenchBuild'){
   noExtra(a,['sourceId','runId']);return name==='cancelWorkbenchBuild'?builds.view(a,true):awaitBuild(()=>builds.view(a))
  }
  if(name==='planWorkbenchDeployment'||name==='deployWorkbenchRelease'){
   noExtra(a,['sourceId','workflow','tag','commitSha'])
   operationPhase(name==='planWorkbenchDeployment'?'provider_preflight':'provider_dispatch')
   return name==='planWorkbenchDeployment'?deployments.plan(a):deployments.dispatch(a)
  }
  if(name==='getWorkbenchDeploymentStatus'){noExtra(a,['sourceId','deploymentId']);return deployments.status(a)}
  if(name==='trackWorkbenchPushWorkflow'){noExtra(a,['sourceId','workflow','commitSha']);return deployments.trackPush(a)}
  if(name==='findBrainCapabilities'){
   noExtra(a,['query'])
   const q=cleanText(a.query,140).toLowerCase().trim().split(/\s+/).filter(x=>x.length>2)
   if(!q.length||q.length>8)throw Error('Use one to eight meaningful search terms.')
   const brain=find('stevewesthoek-brain')
   const hits=[]
   for(const rel of ['operations/CLI-MANIFEST.md','docs/skills/skill-index.md']){
    if(!allowed(brain,rel)||!tracked(brain,[rel]).has(rel))continue
    const f=projectPath(brain.root,rel)
    if(fs.lstatSync(f).size>524288)continue
    for(const line of fs.readFileSync(f,'utf8').split('\n')){
     const l=line.toLowerCase(),rank=q.filter(x=>l.includes(x)).length
     if(rank&&/^\s*(?:#|\||[-*] )/.test(line)&&!/(?:-----BEGIN|ghp_|github_pat_|Bearer +|token\s*[=:]|password\s*[=:])/i.test(line))hits.push({source:rel,text:line.slice(0,320),rank})
    }
   }
   return {catalogMatches:hits.sort((a,b)=>b.rank-a.rank).slice(0,12),note:'Catalog references are not permission or proof of connector availability.'}
  }
  if(ownerGitSyncTools.has(name)){
   operationPhase('arguments')
   noExtra(a,['sourceId','expectedHead','expectedRemoteHead'])
   operationPhase('git_admission')
   if(!ownerChat)throw new OperationPolicyError('git_sync_owner_only','Git sync is not available in this connection.','Use the approved Office owner connection.')
   dialogAvailable()
   if(appRuntimes.hasActive(a.sourceId))throw new OperationPolicyError('git_sync_active_preview','A candidate preview is active.','Stop the exact preview before synchronizing.')
   builds.assertIdle()
   gitBusy=true
   try{return await (name==='fetchWorkbenchGitUpstream'?gitSync.fetch(a):gitSync.fastForward(a))}finally{gitBusy=false}
  }
  if(name==='getWorkbenchGitStatus'){noExtra(a,['sourceId']);return {...await gitTools.status(a.sourceId),project:projectContext(find(a.sourceId)),mastermindVersion:version}}
  if(name==='inspectWorkbenchGit'){
   if(a?.mode==='retirement')retirementRevision(a)
   noExtra(a,['sourceId','mode'],['left','right','retainedRevision','path','leftRef','rightRef','offset','pathPrefix','inventoryDigest','worktreePath','branch','limit'])
   const r=find(a.sourceId)
   if(r.kind!=='repo'||r.readmeOnly||r.identity.topLevelOnly)throw Error('Use an active ordinary Git repository.')
   return inspectAdvancedGit(r,a,{canInspect:allowed})
  }
  if(name==='inspectWorkbenchArtifact'){
   noExtra(a,['sourceId','mode','path'],['revision','startLine','endLine','packages','offset','limit'])
   const r=find(a.sourceId)
   if(r.kind!=='repo'||r.readmeOnly||r.identity.topLevelOnly)throw Error('Use an active ordinary Git repository.')
   if(a.mode==='workflow'&&!ownerChat)throw Error('Committed workflow inspection is not available in this connection.')
   return inspectRepositoryArtifact(r,a,{canInspect:allowed})
  }
  if(name==='createWorkbenchCandidate'){
   noExtra(a,['sourceId','baseCommit']);const r=find(a.sourceId)
   if(!ownerChat||!automatic(r))throw Error('Candidate creation is not available for this source.')
   dialogAvailable();gitBusy=true
   try{return await makeCandidate({r,baseCommit:a.baseCommit,parent:candidateParent,validate:()=>{
    const now=find(a.sourceId)
    if(now.root!==r.root||now.identity.inode!==r.identity.inode||now.identity.device!==r.identity.device||
       git(r.root,['rev-parse','HEAD']).trim()!==a.baseCommit)throw Error('Source changed before candidate registration.')
   },register:root=>{
    const current=added(),identity=identify(root,'repo'),id=sourceId(root)
    if(Object.keys(current).length>=120)throw Error('Revoke unused sources before adding more.')
    const entry={id,root,name:path.basename(root),aliases:[],kind:'repo',identity,githubOrigin:null,candidate:{parentId:r.id,baseCommit:a.baseCommit}}
    save(grantFile,{...current,[id]:entry})
    return {...descriptor(entry),baseCommit:a.baseCommit,parentSourceId:r.id,branch:'mastermind-candidate',origin:null,verified:true}
   }})}finally{gitBusy=false}
  }
  if(name==='requestWorkbenchCandidateIntegration'){
   noExtra(a,['sourceId','candidateSourceId','candidateCommit','expectedParentHead','reviewBranch','paths'])
   if(!ownerChat)throw Error('Candidate integration is not available in this connection.')
   find(a.sourceId);find(a.candidateSourceId);dialogAvailable();retain(integrations)
   if(integrations.size>=100)throw Error('Candidate integration receipt capacity reached.')
   const integrationId=randomUUID(),job={integrationId,sourceId:a.sourceId,status:'pending',verified:false,when:Date.now()}
   integrations.set(integrationId,job);gitBusy=true
   void Promise.resolve().then(()=>integrateWorkbenchCandidate({...a,find,canWrite,approval}))
    .then(result=>Object.assign(job,result,{status:result.verified?'integrated':'not_integrated'}))
    .catch(e=>Object.assign(job,{status:'not_integrated',reason:e instanceof Error?e.message:'Candidate integration failed.',...(e?.details??{})}))
    .finally(()=>{gitBusy=false})
   return {...job}
  }
  if(name==='getWorkbenchCandidateIntegrationStatus'){
   noExtra(a,['sourceId','integrationId']);find(a.sourceId);retain(integrations)
   const job=integrations.get(a.integrationId)
   if(!job||job.sourceId!==a.sourceId)throw Error('No matching candidate integration receipt in this source.')
   return {...job}
  }
  if(name==='generateWorkbenchCandidatePrisma'){
   noExtra(a,['sourceId'],['schemaPath','network'])
   if(!ownerChat||a.network!==undefined&&typeof a.network!=='boolean')throw Error('Choose a candidate and optional artifact download mode.')
   dialogAvailable()
   const job=builds.start({sourceId:a.sourceId,task:prismaTask,prisma:true,schemaPath:a.schemaPath??'prisma/schema.prisma',network:a.network===true})
   return awaitBuild(()=>builds.view({sourceId:a.sourceId,runId:job.runId}))
  }
  if(name==='installWorkbenchCandidateDependencies'){
   noExtra(a,['sourceId'],['network'])
   if(!ownerChat||a.network!==undefined&&typeof a.network!=='boolean')throw Error('Choose a candidate and optional network mode.')
   dialogAvailable()
   const job=builds.start({sourceId:a.sourceId,task:npmTask,install:true,network:a.network===true})
   return awaitBuild(()=>builds.view({sourceId:a.sourceId,runId:job.runId}))
  }
  if(name==='commitWorkbenchChanges'){
   operationPhase('git_admission')
   noExtra(a,['sourceId','paths','message']);dialogAvailable();gitBusy=true
   try{return await gitTools.commit(a)}finally{gitBusy=false}
  }
  if(name==='pushWorkbenchCommit'){
   operationPhase('git_admission')
   noExtra(a,['sourceId','commitSha','branch']);dialogAvailable();gitBusy=true
   try{return await gitTools.push(a)}finally{gitBusy=false}
  }
  if(name==='moveWorkbenchFile'||name==='deleteWorkbenchFile'){
   const move=name==='moveWorkbenchFile'
   noExtra(a,move?['sourceId','path','destination','version']:['sourceId','path','version'])
   const r=find(a.sourceId)
   if(!canWrite(r,a.path))throw Error('Source path is outside the approved edit scope. Use an ordinary repository-relative file path.')
   if(move&&!canWrite(r,a.destination,true))throw Error('Destination path is outside the approved edit scope. Choose an ordinary path inside this same source.')
   if(typeof a.version!=='string'||!(/^[a-f0-9]{64}$/).test(a.version))throw Error('Read the source file first and use its returned version.')
   dialogAvailable()
   const source=projectPath(r.root,a.path)
   const destination=move?path.join(r.root,a.destination):null
   if(move&&boundPath(r.root,a.destination))projectPath(r.root,a.destination,true)
   if(move&&fs.existsSync(destination))throw Error('Destination exists. Mastermind will not overwrite it.')
   if(r.kind==='repo'){
    if(!exactFiles(r,[a.path]).has(a.path))throw Error('The source is ignored by Git or outside the active repo.')
    if(move){
     let ignored=false
     try{ignored=!!git(r.root,['check-ignore','--no-index','--','./'+a.destination]).trim()}catch(e){if(e.status!==1)throw Error('Unable to verify ignore rules.')}
     if(ignored)throw Error('Git ignores the destination.')
    }
   }
   const perform=()=>{
    const now=find(a.sourceId)
    if(!canWrite(now,a.path)||projectPath(now.root,a.path)!==source||
      (move&&!canWrite(now,a.destination,true)))throw Error('File scope changed before the operation.')
    const before=fs.lstatSync(source)
    if(before.size>262144)throw Error('File exceeds the bounded operation size.')
    const buffer=fs.readFileSync(source)
    new TextDecoder('utf-8',{fatal:true}).decode(buffer)
    if(buffer.includes(0)||sha(buffer)!==a.version)throw Error('The file is not ordinary text or changed since it was read.')
    const unchanged=(links)=>{
     const current=fs.lstatSync(source)
     return current.isFile()&&current.dev===before.dev&&current.ino===before.ino&&current.nlink===links&&current.size===before.size&&current.mtimeMs===before.mtimeMs&&sha(fs.readFileSync(source))===a.version
    }
    const recoveryId=move?null:randomUUID()
    const saved=move?destination:path.join(state,'chat-deleted-'+recoveryId+'.json')
    if(move){
     const created=[]
     try{
      let parent=now.root
      for(const part of a.destination.split('/').slice(0,-1)){
       parent=path.join(parent,part)
       try{fs.mkdirSync(parent);created.push(parent)}catch(e){if(e.code!=='EEXIST')throw e}
       if(!boundPath(now.root,path.relative(now.root,parent)+'/mastermind-check'))throw Error('The destination parent is not an ordinary project directory.')
      }
      if(projectPath(now.root,a.destination,true)!==saved)throw Error('Destination changed before the move.')
      fs.linkSync(source,saved) // Never overwrites a destination that appeared after validation.
     }catch(e){
      for(const dir of created.reverse()){try{fs.rmdirSync(dir)}catch{/* Preserve any intervening files. */}}
      if(e.code==='EEXIST')throw Error('Destination exists. Mastermind will not overwrite it.')
      throw e
     }
    }else{
     const fd=fs.openSync(saved,'wx',0o600)
     try{fs.writeFileSync(fd,JSON.stringify({sourceId:a.sourceId,path:a.path,version:a.version,mode:before.mode&0o777,bytes:buffer.toString('base64')}));fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
    }
    if(!unchanged(move?2:1)|| (move&&sha(fs.readFileSync(saved))!==a.version))throw Error('Source changed during the operation. Inspect both paths; do not retry blindly.')
    try{fs.unlinkSync(source)}catch{throw Error('Source removal did not complete. Inspect the project before retrying.')}
    if(fs.existsSync(source)||(move&&sha(fs.readFileSync(saved))!==a.version))throw Error('Final file state could not be verified. Inspect before retrying.')
    return {sourceId:a.sourceId,path:a.path,...(move?{destination:a.destination}:{recoveryId}),version:a.version,verified:true,status:move?'moved':'deleted'}
   }
   if(automatic(r))return perform()
   gitBusy=true
   try{return await approval(cleanText(move?'Move '+a.path+' to '+a.destination:'Remove '+a.path+' and keep a private recovery copy.'),perform)}finally{gitBusy=false}
  }
  if(name==='applyWorkbenchPatchBatch'){
   operationPhase('edit_admission')
   noExtra(a,['sourceId','batchId','head','edits']);return runEditBatch(a)
  }
  if(name==='requestWorkbenchEdit'){
   operationPhase('edit_admission')
   noExtra(a,['sourceId','path','changeType'],['find','replace','content','version','patches',...selectors])
   const r=find(a.sourceId)
   dialogAvailable()
   let preflight
   try{preflight=preflightEdit(r,a)}catch(e){
    if(!(e instanceof EditTextError))throw e
    return {sourceId:a.sourceId,path:a.path,status:'not_applied',verified:false,...e.details}
   }
   const {result:rejected,specs,creation}=preflight
   if(rejected)return rejected
   const {sourceId,path,changeType,version:expectedFileVersion}=a
   const edit={sourceId,path,changeType,...(changeType==='create'?{content:creation}:{})}
   const editId=randomUUID(),job={editId,sourceId:a.sourceId,path:a.path,status:'pending',when:Date.now()}
   jobs.set(editId,job)
   const completion=router('applyWorkbenchFileChange',edit,{expectedFileVersion,exactPatches:specs}).then(result=>Object.assign(job,result,{status:result.verified?'applied':'not_applied'})).catch(e=>{
    job.status='not_applied';job.reason=e instanceof Error?e.message:'Edit was not applied.'
    if(e instanceof EditTextError||e instanceof PathAccessError)Object.assign(job,e.details,{verified:false})
   })
   if(automatic(r)&&!exactMindPatch(r,path))await completion
   return {...job}
  }
  if(name==='getWorkbenchEditStatus'){
   noExtra(a,['sourceId','editId']);find(a.sourceId)
   const job=jobs.get(a.editId)
   if(!job||job.sourceId!==a.sourceId)throw Error('No receipt in that source. Read the file before retrying an uncertain edit.')
   return {...job}
  }
  throw Error('This tool is not exposed by the private ChatGPT connection.')
 }
 return {
  tools:Object.entries(names).filter(([name])=>ownerChat||!ownerCandidateTools.has(name)&&!ownerGitSyncTools.has(name)).map(([name,schema])=>({name,...schema,annotations:{readOnlyHint:!ownerGitSyncTools.has(name)&&!['selectWorkbenchCandidateRuntime','startWorkbenchCandidateApp','stopWorkbenchCandidateApp','checkWorkbenchCandidateHttp','saveWorkbenchGoal','applyWorkbenchPatchBatch','requestWorkbenchEdit','moveWorkbenchFile','deleteWorkbenchFile','commitWorkbenchChanges','pushWorkbenchCommit','createWorkbenchCandidate','installWorkbenchCandidateDependencies','generateWorkbenchCandidatePrisma','requestWorkbenchCandidateIntegration','runWorkbenchBuild','cancelWorkbenchBuild','deployWorkbenchRelease',queueName,revokeName].includes(name),idempotentHint:name==='saveWorkbenchGoal'?false:name==='applyWorkbenchPatchBatch'?true:undefined,destructiveHint:['fastForwardWorkbenchGitUpstream','stopWorkbenchCandidateApp','requestWorkbenchCandidateIntegration','installWorkbenchCandidateDependencies','applyWorkbenchPatchBatch','requestWorkbenchEdit','moveWorkbenchFile','deleteWorkbenchFile','commitWorkbenchChanges','pushWorkbenchCommit','deployWorkbenchRelease','cancelWorkbenchBuild',revokeName].includes(name),openWorldHint:ownerGitSyncTools.has(name)||['generateWorkbenchCandidatePrisma','inspectWorkbenchGit','pushWorkbenchCommit','installWorkbenchCandidateDependencies','deployWorkbenchRelease','planWorkbenchDeployment','getWorkbenchDeploymentStatus','trackWorkbenchPushWorkflow'].includes(name)},_meta:{securitySchemes:[{type:'oauth2',scopes:[]}],...gitSummaryMeta(name)}})),
  call,sourceForBuild:find
 }
}
