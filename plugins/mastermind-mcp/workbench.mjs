import {operatorWorkerArgs} from '../../operator-config.mjs'
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {randomUUID} from 'node:crypto'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {spawn} from 'node:child_process'
import {state,sha,save,readState,source,sourceId,projectRoot,projectPath,git,cleanText} from './trust.mjs'
import {approve} from './approve.mjs'
import {fileRanges,normalizeEditCreation,normalizeExactPatches,planExactPatches} from './text-edits.mjs'
import {approvalMode, approvalRevision, storeApprovalMode, routineBuild} from './build-approval.mjs'
import {githubTarget} from './github.mjs'
import {githubRepo,productionIntent,productionStatus} from './deploy.mjs'
const here=path.dirname(fileURLToPath(import.meta.url))
const S={type:'string'}
const strings={type:'array',items:S,maxItems:12}
const field=(description,required,properties)=>({description,inputSchema:{type:'object',additionalProperties:false,required,properties}})
export const dispatch={
 getWorkbenchStatus:field('List owner-approved sources, exact IDs, and approval modes.',[],{}),
 setWorkbenchApprovalMode:field('Ask the owner to switch this registered project between Ask and Auto-approve local builds until switched back to Ask. Never change the mode unless the user asks.', ['sourceId','mode'],{sourceId:S,mode:{enum:['ask','auto_build']}}),
 setWorkbenchActiveSource:field('Register an exact project folder once through the owner macOS approval dialog.', ['root'],{root:S}),
 readWorkbenchContext:field('Read or search ordinary text in an approved project.', ['sourceId','mode'],{sourceId:S,mode:{enum:['read_paths','search','list_files']},paths:strings,query:S}),
 applyWorkbenchFileChange:field('Propose one exact scoped patch or create using the project approval mode.', ['sourceId','path','changeType'],{sourceId:S,path:S,changeType:{enum:['patch','create']},find:S,replace:S,content:S}),
 commitWorkbenchChanges:field('Commit only exact reviewed files using the project approval mode.', ['sourceId','paths','message'],{sourceId:S,paths:strings,message:S}),
 runWorkbenchCommand:field('Start a sandboxed repository shell job; only listed routine build commands can auto-approve. Read or cancel a durable exact-source job without Terminal.', ['sourceId','phase'],{sourceId:S,phase:{enum:['start','status','cancel','launch','github_push','deploy','deploy_status']},command:S,packageDir:S,commitSha:S,branch:S,workflow:S,tag:S,deploymentId:S,timeoutMs:{type:'integer',minimum:1000,maximum:300000},runId:S})
}
const registry=path.join(state,'sources.json')
function keys(a,required,optional=[]){if(!required.every(k=>Object.hasOwn(a,k))||Object.keys(a).some(k=>!required.includes(k)&&!optional.includes(k)))throw Error('Arguments outside the tool contract.')}
export function readWorkbenchText(f,max=262144){
 const fd=fs.openSync(f,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
 try{
  const s=fs.fstatSync(fd)
  if(!s.isFile()||s.nlink!==1||s.size>max)throw Error('Not a bounded ordinary file.')
  const b=fs.readFileSync(fd)
  if(b.length>max)throw Error('Not a bounded ordinary file.')
  const t=b.toString('utf8')
  if(t.includes('\uFFFD')||t.includes('\x00'))throw Error('Only UTF-8 text is supported.')
  return {text:t,mode:s.mode&0o777,hash:sha(b)}
 }finally{fs.closeSync(fd)}
}
function scrub(s){
 let inPrivateKey=false
 return s.split('\n').map(l=>{
  if (/-----BEGIN [^-]*PRIVATE KEY-----/.test(l)) inPrivateKey=true
  if(inPrivateKey){
   if (/-----END [^-]*PRIVATE KEY-----/.test(l)) inPrivateKey=false
   return '[possible credential removed]'
  }
  return /(?:Bearer +[A-Za-z0-9._-]{16,}|(?:token|secret|password|api[_-]?key)\s*[:=]\s*['"]?[A-Za-z0-9_./+-]{20,}|\b(?:sk-|ghp_|github_pat_|xox[baprs]-)[A-Za-z0-9_-]{12,})/i.test(l)?'[possible credential removed]':l
 }).join('\n')
}
const list=(r)=>git(r,['ls-files','-z','--cached','--others','--exclude-standard']).split('\x00').filter(Boolean)
const head=(r)=>git(r,['rev-parse','HEAD']).trim()
function recognizedGit(root){
 if(!fs.lstatSync(path.join(root,'.git')).isDirectory()||git(root,['rev-parse','--show-toplevel']).trim()!==root)throw Error('This operation requires the exact root of a regular Git repository.')
}
function checkPathList(root,a){
 if(!Array.isArray(a)||!a.length||a.length>12||a.length!==new Set(a).size)throw Error('Specify 1–12 distinct paths.')
 a.forEach(p=>projectPath(root,p))
 return a
}
function jobFile(runId){
 if(typeof runId!=='string'||!/^[-a-f0-9]{36}$/.test(runId))throw Error('Bad run ID.')
 return path.join(state,runId+'.json')
}
function jobView(j){
 const {command,root,head,pid,grantId,...safe}=j
 if(j.status==='running'&&(!Number.isInteger(pid)||!alive(pid)))safe.status='interrupted'
 if(j.status==='approved'&&Date.now()-Date.parse(j.approvedAt)>30000)safe.status='interrupted'
 if(safe.outcome)safe.outcome={...safe.outcome,stdout:scrub(safe.outcome.stdout??''),stderr:scrub(safe.outcome.stderr??'')}
 return safe
}
function alive(pid){try{process.kill(pid,0);return true}catch{return false}}
function render(title,root,body){return title+'\n\nProject: '+root+'\n\n'+body}
export function createRouter({approval=approve,resolveSource=source,listFiles=(_id,root)=>list(root),filterFiles=(_id,paths)=>paths,authorizePaths=()=>{},allowAuto=true,scopedApproval}={}){
let busy=false
const withApproval=async(review,fn)=>{if(busy)throw Error('An approval for this plugin is already in progress.');busy=true;try{return await approval(review,fn)}finally{busy=false}}
const withLocalApproval=async(id,root,eligible,review,fn,filePath)=>{
 if(eligible&&scopedApproval)return scopedApproval(id,review,()=>fn(null),withApproval,filePath)
 if(eligible&&allowAuto){
  const {mode,grantId}=approvalMode(id,root)
  if(mode==='auto_build')return {...await fn(grantId),approvalMode:mode}
 }
 return withApproval(review,()=>fn(null))
}
async function invoke(name,a,{expectedFileVersion,exactPatches}={}){
 if(name==='getWorkbenchStatus'){
  keys(a,[])
  return {sources:Object.entries(readState(registry,{})).map(([id,x])=>({id,root:x.root,...approvalMode(id,x.root,{includeGrant:false})})),deployment:'GitHub Actions with an existing immutable release and production workflow; no destination configured globally'}
 }
 if(name==='setWorkbenchActiveSource'){
  keys(a,['root'])
  const p=projectRoot(a.root)
  recognizedGit(p.root)
  const id=sourceId(p.root)
  const original=readState(registry,{})[id]
  if(original?.device===p.device&&original?.inode===p.inode)return {sourceId:id,root:p.root,verified:true,alreadyRegistered:true}
  return withApproval(render('Trust this exact project',p.root,'This makes the repository available to Mastermind MCP. New projects start in Ask mode.'),()=>{
   const now=projectRoot(p.root)
   if(now.device!==p.device||now.inode!==p.inode)throw Error('Project identity changed.')
   const current=readState(registry,{})
   save(registry,{...current,[id]:p})
   return {sourceId:id,root:p.root,verified:true}
  })
 }
 const root=resolveSource(a.sourceId)
 if(name==='setWorkbenchApprovalMode'){
  keys(a,['sourceId','mode'])
  if(!['ask','auto_build'].includes(a.mode))throw Error('Choose Ask or Auto-approve local builds.')
  const identity=projectRoot(root)
  // Reducing permissions never needs to wait on a pending prompt.
  if(a.mode==='ask')return {sourceId:a.sourceId,...storeApprovalMode(a.sourceId,identity,'ask')}
  const revision=approvalRevision(a.sourceId)
  return withApproval(render('Enable Auto-approve local builds until you switch back to Ask?',root,
   'Mastermind can edit ordinary project files, make scoped local commits, and start routine sandboxed builds, tests, lint, type-checks and loopback previews without asking each time. Project scripts execute code. Use this only for a project you trust. GitHub push, deployment and other shell commands still require approval. Switch to Ask at any time; this does not stop work already running.'),()=>{
    const now=projectRoot(resolveSource(a.sourceId))
    if(now.root!==root||now.device!==identity.device||now.inode!==identity.inode)throw Error('Project identity changed.')
    if(approvalRevision(a.sourceId)!==revision)throw Error('Approval mode changed while the request was open. Review the current project approval mode.')
    return {sourceId:a.sourceId,...storeApprovalMode(a.sourceId,identity,a.mode)}
  })
 }
 if(name==='readWorkbenchContext'){
  if(a.mode==='read_paths'){
   keys(a,['sourceId','mode','paths'])
   authorizePaths(a.sourceId,a.paths,'read')
   return {sourceId:a.sourceId,files:checkPathList(root,a.paths).map(p=>{const x=readWorkbenchText(projectPath(root,p)), safe=scrub(x.text);return {path:p,version:x.hash,content:safe.slice(0,12000),truncated:Math.max(safe.length,x.text.length)>12000}})}
  }
  if(a.mode==='list_files'){
   keys(a,['sourceId','mode'])
   const items=filterFiles(a.sourceId,await listFiles(a.sourceId,root)).filter(p=>{try{projectPath(root,p);return true}catch{return false}})
   return {sourceId:a.sourceId,paths:items.slice(0,100),truncated:items.length>100}
  }
  if(a.mode==='search'){
   keys(a,['sourceId','mode','query'])
   const q=cleanText(a.query,160).toLowerCase()
   if(q.length<3)throw Error('Enter a literal search query with at least three characters.')
   const matches=[]
   const items=filterFiles(a.sourceId,await listFiles(a.sourceId,root))
   for(const p of items.slice(0,250)){
    if(matches.length>=12)break
    try{const rows=scrub(readWorkbenchText(projectPath(root,p),65536).text).split('\n');for(let i=0;i<rows.length&&matches.length<12;i++)if(rows[i].toLowerCase().includes(q))matches.push({path:p,line:i+1,text:rows[i].slice(0,350)})}catch{}
   }
   return {sourceId:a.sourceId,matches,bounded:true}
  }
  throw Error('Choose an advertised read mode.')
 }
 if(name==='readWorkbenchFileRanges'){
  keys(a,['sourceId','path','ranges'],['version'])
  authorizePaths(a.sourceId,[a.path],'read')
  const x=readWorkbenchText(projectPath(root,a.path))
  if(a.version!==undefined){
   if(typeof a.version!=='string'||!/^[a-f0-9]{64}$/.test(a.version))throw Error('Use an exact file version.')
   if(a.version!==x.hash)return {sourceId:a.sourceId,path:a.path,status:'stale_version',version:x.hash}
  }
  return {sourceId:a.sourceId,path:a.path,status:'ok',version:x.hash,...fileRanges(scrub(x.text),a.ranges)}
 }
 if(name==='applyWorkbenchFileChange'){
  keys(a,['sourceId','path','changeType'],a.changeType==='patch'?['find','replace']:['content'])
  const create=a.changeType==='create'
  if(!create&&a.changeType!=='patch')throw Error('Choose patch or create.')
  authorizePaths(a.sourceId,[a.path],create?'create':'patch')
  const f=projectPath(root,a.path,create)
  if(create&&fs.existsSync(f))throw Error('File exists; use an exact patch.')
  const before=create?null:readWorkbenchText(f)
  if(expectedFileVersion!==undefined&&before?.hash!==expectedFileVersion)throw Error('File version changed before the patch; nothing was applied.')
  let after,changes,review
  if(create){
   if(exactPatches!==undefined)throw Error('Exact replacements are only available for existing files.')
   after=normalizeEditCreation(a.content)
   review='Create '+a.path+'\n\n'+after.replace(/\r/g,'\\r')
  }else{
   const specs=normalizeExactPatches(exactPatches??[{find:a.find,replace:a.replace}])
   const plan=planExactPatches(before.text,specs)
   if(plan.error){
    if(exactPatches!==undefined)return {sourceId:a.sourceId,path:a.path,status:'not_applied',currentVersion:before.hash,...plan.error,verified:false}
    throw Error('Patch requires one exact match and a changed result.')
   }
   ;({after,changes}=plan)
   review='Patch '+a.path+'\n\n'+specs.map((p,i)=>'Replacement '+(i+1)+' at '+changes[i].positions.map(q=>q.line+':'+q.column).join(', ')+'\nBefore:\n'+p.find.replace(/\r/g,'\\r')+'\nAfter:\n'+p.replace.replace(/\r/g,'\\r')).join('\n\n')
  }
  return withLocalApproval(a.sourceId,root,true,render('Review file change',root,review),()=>{
   authorizePaths(a.sourceId,[a.path],create?'create':'patch')
   const current=projectPath(resolveSource(a.sourceId),a.path,create)
   if(current!==f||(create?fs.existsSync(f):readWorkbenchText(f).hash!==before.hash))throw Error('File changed after review.')
   const tmp=path.join(path.dirname(f),'.mastermind-'+randomUUID())
   try{
    if(exactPatches!==undefined){
     const fd=fs.openSync(tmp,'wx',before.mode)
     try{fs.fchmodSync(fd,before.mode);fs.writeFileSync(fd,after);fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
     if(sha(fs.readFileSync(tmp))!==sha(after))throw Error('Staged content did not verify.')
     authorizePaths(a.sourceId,[a.path],'patch')
     if(projectPath(resolveSource(a.sourceId),a.path)!==f||readWorkbenchText(f).hash!==before.hash)throw Error('File changed before publication; no edit was published.')
    }else fs.writeFileSync(tmp,after,{flag:'wx',mode:before?.mode??0o600})
    if(create){fs.linkSync(tmp,f);fs.unlinkSync(tmp)}else fs.renameSync(tmp,f)
   }finally{if(fs.existsSync(tmp))fs.unlinkSync(tmp)}
   if(readWorkbenchText(f).hash!==sha(after))throw Error('Readback did not verify. Read the file before retrying.')
   return {sourceId:a.sourceId,path:a.path,version:sha(after),verified:true,
    ...(exactPatches!==undefined?{previousVersion:before.hash,changes}:{})}
  },a.path)
 }
 if(name==='commitWorkbenchChanges'){
  keys(a,['sourceId','paths','message'])
  recognizedGit(root)
  const files=checkPathList(root,a.paths)
  const message=cleanText(a.message,220)
  if(message.includes('\n'))throw Error('Use one commit subject.')
  if(git(root,['diff','--cached','--name-only']).trim())throw Error('Clear the existing staging area before a scoped commit.')
  const want=head(root)
  const hashes=files.map(p=>readWorkbenchText(projectPath(root,p)).hash)
  const diff=git(root,['diff','--no-ext-diff','--no-textconv','HEAD','--',...files])
  if(!diff||diff.length>1350)throw Error('Commit needs a complete bounded tracked-file diff in this build.')
  return withLocalApproval(a.sourceId,root,true,render('Review local Git commit',root,message+'\n\n'+diff),async grantId=>{
   if(resolveSource(a.sourceId)!==root||head(root)!==want||git(root,['diff','--cached','--name-only']).trim()||files.some((p,i)=>hashes[i]!==readWorkbenchText(projectPath(root,p)).hash))throw Error('Commit state changed after approval.')
   const {default:{runSafeCommand}}=await import('../runners/command-runner.cjs')
   const quote=v=>"'"+v.split("'").join("'\"'\"'")+"'"
   const user=cleanText(git(root,['config','--get','user.name']).trim(),120)
   const email=cleanText(git(root,['config','--get','user.email']).trim(),180)
   const command=['git','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','commit.gpgsign=false',
    '-c','user.name='+user,'-c','user.email='+email,'commit','--only','--no-verify','-m',message,'--',...files].map(quote).join(' ')
   if(grantId!==null&&approvalMode(a.sourceId,root).grantId!==grantId)throw Error('Auto-build approval was revoked or is no longer valid for this project.')
   const result=await runSafeCommand({sourceId:a.sourceId,sourceRoot:root,commandKind:'run_repo_shell',commandText:command,
    timeoutMs:15000,networkAccess:false,ownerShellWorktrees:[]})
   if(result.status!=='completed'||result.exitCode!==0||result.details?.repositorySandbox!==true){console.error('Fixture runner result:',JSON.stringify({status:result.status,exitCode:result.exitCode,sandbox:result.details?.repositorySandbox,reason:result.reason,stderr:result.stderr?.slice(-500)}));throw Error('Sandboxed Git commit did not complete; inspect the project before retrying.')}
   const changed=git(root,['diff-tree','--no-commit-id','--name-only','-r','-z','HEAD']).split('\x00').filter(Boolean)
   if(git(root,['rev-parse','HEAD^']).trim()!==want||changed.some(x=>!files.includes(x))||!changed.length)throw Error('Commit landed but its exact scope did not verify.')
   return {sourceId:a.sourceId,commitSha:head(root),paths:changed,verified:true}
  })
 }
 if(name==='runWorkbenchCommand'){
  if(a.phase==='deploy_status'){
   keys(a,['sourceId','phase','deploymentId'])
   if(!/^[a-f0-9-]{36}$/.test(a.deploymentId))throw Error('Invalid deployment ID.')
   const saved=readState(path.join(state,'deploy-'+a.deploymentId+'.json'),null)
   if(!saved||saved.sourceId!==a.sourceId||saved.repo!==githubRepo(root))throw Error('Deployment is not in the exact source scope.')
   if(saved.state==='dispatching')return {...saved,verifiedDispatch:false,verifiedProduction:false,requiresReconciliation:true}
   return productionStatus(saved)
  }
  if(a.phase==='deploy'){
   keys(a,['sourceId','phase','workflow','tag','commitSha'])
   const repo=githubRepo(root)
   const plan=productionIntent(repo,a.workflow,a.tag,a.commitSha)
   return withApproval(render('Dispatch the real production workflow',root,plan.review),()=>{
     if(resolveSource(a.sourceId)!==root||githubRepo(root)!==repo)throw Error('Destination binding changed.')
     const deploymentId=randomUUID()
     const dedupe=sha(JSON.stringify([repo,a.workflow,a.tag,a.commitSha]))
     const intent=path.join(state,'dispatch-'+dedupe+'.lock')
     let fd
     try{fd=fs.openSync(intent,'wx',0o600)}catch(e){if(e.code==='EEXIST')throw Error('That exact deployment already has a dispatch record. Inspect it; do not replay.');throw e}
     try{fs.writeFileSync(fd,deploymentId+'\n');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
     const receiptPath=path.join(state,'deploy-'+deploymentId+'.json')
     save(receiptPath,{sourceId:a.sourceId,deploymentId,repo,workflow:a.workflow,tag:a.tag,commitSha:a.commitSha,state:'dispatching'})
     try{
      const result=plan.dispatch()
      const saved={sourceId:a.sourceId,deploymentId,state:'dispatched',...result}
      save(receiptPath,saved)
      return saved
     }catch{throw Error('No final dispatch receipt for '+deploymentId+'. Reconcile that exact operation; do not repeat it.') }
   })
  }
  if(a.phase==='status'||a.phase==='cancel'){
   keys(a,['sourceId','phase','runId'])
   const j=readState(jobFile(a.runId),null)
   if(!j||j.root!==root||j.sourceId!==a.sourceId)throw Error('Run is outside the exact source scope.')
   const view=jobView(j)
   if(a.phase==='cancel'&&['running','approved'].includes(view.status)){
    fs.closeSync(fs.openSync(path.join(state,a.runId+'.cancel'),'a',0o600))
    view.cancellationRequested=true
   }
   return view
  }
  if(a.phase==='github_push'){
   keys(a,['sourceId','phase','branch','commitSha'])
   recognizedGit(root)
   const delivery=githubTarget(root,a.branch,a.commitSha)
   try{return await withApproval(render('Push this GitHub commit',root,delivery.repo+' / '+delivery.branch+'\nCommit: '+delivery.sha+
    '\nExpected ref: '+(delivery.prev||'(unborn)')+'\nThis can trigger existing GitHub workflows, including deployments.'),()=>{
     if(resolveSource(a.sourceId)!==root)throw Error('Project registration changed.')
     return delivery.send()
   })}finally{delivery.dispose()}
  }
  const launch=a.phase==='launch'
  keys(a,launch?['sourceId','phase','packageDir']:['sourceId','phase','command'],launch?[]:['packageDir','timeoutMs'])
  if(!launch&&a.phase!=='start')throw Error('Choose a run action.')
  recognizedGit(root)
  const command=launch?'':cleanText(a.command,1500)
  const dir=a.packageDir??'.'
  if(typeof dir!=='string'||dir.length>400||path.isAbsolute(dir)||dir.split('/').some(x=>x==='..'))throw Error('Choose a directory inside the exact source.')
  const cwd=path.resolve(root,dir)
  if(fs.realpathSync(cwd)!==cwd||!fs.statSync(cwd).isDirectory()||(cwd!==root&&!cwd.startsWith(root+'/')))throw Error('Unsafe work directory.')
  const timeout=a.timeoutMs??120000
  if(!Number.isInteger(timeout)||timeout<1000||timeout>300000)throw Error('Invalid run duration.')
  if(launch&&!/^dist(?:\/[A-Za-z0-9_-]+)*$/.test(dir))throw Error('Use an exact dist/ folder for a local static preview.')
  const current=head(root)
  return withLocalApproval(a.sourceId,root,launch||routineBuild(command),render(launch?'Launch a loopback preview':'Run a repository shell command',root,'Working directory: '+dir+'\nNetwork: off\nTime limit: '+timeout+' ms\n\n'+command),grantId=>{
   if(resolveSource(a.sourceId)!==root||head(root)!==current)throw Error('Git HEAD changed after approval.')
   const runId=randomUUID()
   save(jobFile(runId),{runId,sourceId:a.sourceId,root,head:current,grantId,status:'approved',approvedAt:new Date().toISOString(),packageDir:dir,timeoutMs:timeout,command,kind:launch?'surface':'shell'})
   const log=fs.openSync(path.join(state,runId+'.log'),'wx',0o600)
   try {
    const worker=spawn(process.execPath,operatorWorkerArgs('shell',[runId]),
     {detached:true,stdio:['ignore',log,log],env:{PATH:path.dirname(process.execPath)+':/usr/bin:/bin',HOME:os.homedir(),GIT_CONFIG_NOSYSTEM:'1'}})
    worker.on('error',()=>{})
    worker.unref()
   }finally{fs.closeSync(log)}
   return {sourceId:a.sourceId,runId,status:'approved',verified:false}
  })
 }
 throw Error('Tool unavailable.')
}
return invoke
}
