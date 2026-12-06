import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFile,execFileSync} from 'node:child_process'
import {promisify} from 'node:util'
import {git,projectRoot,sha} from '../mastermind-mcp/trust.mjs'
import {candidateInstallResidue,gitStatusGroups,ignoredGitKind} from './chat-status-policy.mjs'
import {credentialFinding} from './chat-structural-git.mjs'
import {OperationPolicyError} from './chat-operation-policy.mjs'

const run=promisify(execFile)
const hash=/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/
import {operatorConfig} from '../../operator-config.mjs'
const wkRoot=operatorConfig().repositoryRoot+'/'
const shortRef=/^(?:[A-Za-z0-9][A-Za-z0-9._/-]{0,179})$/
const packageName=/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i
const dangerousText=/(?:\b(?:Bearer\s+|gh[pousr]_|github_pat_|sk_(?:live|test)_|xox[baprs]-|AKIA|ASIA)[A-Za-z0-9_.\/-]{10,}|https?:\/\/[^/\s]+:[^/\s]+@|(?:^|[^\w])(?:[\w-]*(?:token|secret|password|credential|api[_-]?key|private[_-]?key|auth)[\w-]*)\s*[:=]\s*['"]?[A-Za-z0-9_.\/-]{8,})/i
const controls=/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/
const yamlControls=/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g
const protectPath=/(?:^\.|(^|[-_])(?:secrets?|credentials?|tokens?|passwords?|keypairs?)(?:[-_.]|$)|\.(?:pem|p12|key)$)/i
const gitEnv={PATH:'/usr/bin:/bin',HOME:os.homedir(),GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',
 GIT_CONFIG_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',
 GIT_NO_REPLACE_OBJECTS:'1',GIT_PROTOCOL_FROM_USER:'0',LC_ALL:'C'}
const repoName=/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const refName=s=>typeof s==='string'&&shortRef.test(s)&&!s.includes('..')&&!s.includes('//')&&
 s.split('/').every(part=>part&&!part.startsWith('.')&&!part.endsWith('.')&&!part.endsWith('.lock'))
const limitArg=(x,d,max,name='limit')=>{
 if(x===undefined)return d
 if(!Number.isSafeInteger(x)||x<1||x>max)throw Error('Use '+name+' from 1 to '+max+'.')
 return x
}
const keys=(args,mode,required,optional=[])=>{
 if(!args||typeof args!=='object'||Array.isArray(args)||args.mode!==mode||required.some(k=>!Object.hasOwn(args,k))||
    Object.keys(args).some(k=>!['mode','sourceId',...required,...optional].includes(k)))
  throw Error('Use only the arguments for this inspection mode.')
}
const retirementFields=['sourceId','mode','worktreePath','retainedRevision']
const retirementReference='Call inspectWorkbenchGit in worktrees mode to get the exact registered worktreePath. For retirement, supply only sourceId, mode, worktreePath, and one retainedRevision (HEAD, a full commit SHA, or a full refs/heads, refs/remotes or refs/tags name). The legacy right field is accepted instead of retainedRevision. This is read-only.'
export function retirementRevision(a){
 const fail=(reason,message)=>{
  const error=new OperationPolicyError(reason,message+' '+retirementReference,retirementReference)
  error.details={...error.details,mode:'retirement',expectedFields:retirementFields,legacyRevisionField:'right',remediation:retirementReference}
  throw error
 }
 if(!a||typeof a!=='object'||Array.isArray(a)||a.mode!=='retirement'||
    Object.keys(a).some(k=>!retirementFields.includes(k)&&k!=='right'))
  fail('retirement_unexpected_arguments','Retirement preflight received an argument from another mode or an unknown argument.')
 if(typeof a.worktreePath!=='string'||!a.worktreePath)
  fail('retirement_worktree_path_required','Retirement preflight requires worktreePath.')
 const named=Object.hasOwn(a,'retainedRevision'),legacy=Object.hasOwn(a,'right')
 if(named&&legacy)fail('retirement_revision_conflict','Specify retainedRevision or its legacy alias right, not both.')
 const value=named?a.retainedRevision:legacy?a.right:undefined
 if(typeof value!=='string'||!value)
  fail('retirement_revision_required','Retirement preflight requires the revision that will be retained.')
 return value
}
function g(root,a,opts={}){
 try{return git(root,['--no-replace-objects','-c','protocol.allow=never',...a],{env:gitEnv,timeout:14000,maxBuffer:4*1024*1024,...opts})}
 catch(e){if(e.code==='ENOBUFS'||e.code==='ETIMEDOUT')throw Error('Git inspection exceeded its time or output budget.');throw e}
}
function repository(r){
 if(r.kind!=='repo'||r.readmeOnly||r.identity?.topLevelOnly||g(r.root,['rev-parse','--show-toplevel']).trim()!==r.root)
  throw Error('Use an active ordinary Git repository.')
 return r.root
}
function revision(root,value='HEAD'){
 if(typeof value!=='string'||value!=='HEAD'&&!hash.test(value)&&!/^refs\/(heads|remotes|tags)\//.test(value)||
    (!['HEAD'].includes(value)&&!hash.test(value)&&!refName(value)))throw Error('Use HEAD, an exact commit SHA or a full refs/heads, refs/remotes or refs/tags name.')
 let resolved
 try{resolved=g(root,['rev-parse','--verify','--end-of-options',value+'^{commit}']).trim()}
 catch{throw Error('The requested commit or ref is not available in this repository; no fetch was performed.')}
 if(!hash.test(resolved)||hash.test(value)&&value!==resolved)throw Error('Expected an exact commit rather than a tag object or abbreviated ref.')
 return resolved
}
function ancestor(root,left,right){
 try{g(root,['merge-base','--is-ancestor',left,right]);return true}
 catch(e){if(e.status===1)return false;throw Error('Commit ancestry could not be established.')}
}
function compare(root,leftInput,rightInput,limit){
 const left=revision(root,leftInput),right=revision(root,rightInput)
 const shallow=g(root,['rev-parse','--is-shallow-repository']).trim()==='true'
 const relation={leftIsAncestorOfRight:ancestor(root,left,right),rightIsAncestorOfLeft:ancestor(root,right,left)}
 let bases=[]
 try{bases=g(root,['merge-base','--all',left,right]).trim().split('\n').filter(Boolean)}catch(e){if(e.status!==1)throw Error('Cannot read the merge base.')}
 const [leftOnly,rightOnly]=g(root,['rev-list','--left-right','--count',left+'...'+right]).trim().split(/\s+/).map(Number)
 if(![leftOnly,rightOnly].every(n=>Number.isSafeInteger(n)&&n>=0))throw Error('Invalid divergence count.')
 const out={left,right,...relation,shallow,completeHistory:!shallow,mergeBases:bases.slice(0,20),mergeBasesTruncated:bases.length>20,leftOnly,rightOnly}
 if(shallow||!bases.length||leftOnly+rightOnly>300)return {...out,patchComparison:{status:'not_evaluated',reason:shallow?'shallow_history':!bases.length?'no_common_history':'more_than_300_divergent_commits'}}
 const inspect=(base,tip)=>{
  const raw=g(root,['-c','diff.algorithm=myers','-c','diff.external=/usr/bin/false','cherry',base,tip]).trim().split('\n').filter(Boolean)
  const rows=raw.map(l=>{const [state,commit]=l.split(' ');if(!['-','+'].includes(state)||!hash.test(commit))throw Error('Invalid patch comparison result.');return {commit,equivalent:state==='-'}})
  return {nonMergeCommits:rows.length,matched:rows.filter(x=>x.equivalent).length,commits:rows.slice(0,limit),truncated:rows.length>limit}
 }
 return {...out,patchComparison:{status:'evaluated',method:'git_cherry_non_merge_patch_ids',left:inspect(right,left),right:inspect(left,right)}}
}
function worktreeRecords(root){
 const records=g(root,['worktree','list','--porcelain','-z']).split('\0\0').filter(Boolean)
 const protectedRoots=/(?:^|\/)(?:\.[^/]+|Applications|Library|System|private|usr|bin|etc|node_modules|keychains?|credentials?|secrets?)(?:\/|$)/i
 return records.map(s=>{
  const rows=s.split('\0'),p=rows[0].startsWith('worktree ')?rows[0].slice(9):''
  const screen=p===root||p.startsWith(wkRoot)&&p===path.resolve(p)&&!controls.test(p)&&!protectedRoots.test(p.slice(wkRoot.length))
  const value=prefix=>rows.find(l=>l.startsWith(prefix))?.slice(prefix.length)??null
  return {path:screen?p:null,current:p===root,head:value('HEAD '),branch:value('branch refs/heads/'),detached:rows.includes('detached'),
   locked:rows.some(l=>l==='locked'||l.startsWith('locked ')),prunable:rows.some(l=>l==='prunable'||l.startsWith('prunable ')),bare:rows.includes('bare')}
 })
}
function stateCounts(root,r){
 const records=g(root,['status','--porcelain=v2',...gitStatusGroups,'-z']).split('\0')
 const counts={staged:0,unstaged:0,untracked:0,unmerged:0,ignored:0,ignoredDependencies:0,ignoredGenerated:0,generatedUntracked:0,otherUntracked:0}, generatedUntracked=[], seenResidue=new Set()
 for(let i=0;i<records.length;i++){
  const line=records[i],kind=line[0]
  if(kind==='?'){counts.untracked++;const p=line.slice(2)
   const known=r?.root===root?candidateInstallResidue(r,p):null
   if(known){
    if(seenResidue.has(known)){counts.untracked--;continue}
    seenResidue.add(known);counts.generatedUntracked++
    if(generatedUntracked.length<10)generatedUntracked.push({path:known,kind:'dependency_install_residue',gitIgnored:false})
   }else counts.otherUntracked++
   continue}
  if(kind==='!'){counts.ignored++;const classKey=ignoredGitKind(line.slice(2));if(classKey)counts[classKey]++;continue}
  if(!['1','2','u'].includes(kind))continue
  if(kind==='2')i++
  if(kind==='u')counts.unmerged++
  if(line[2]!=='.')counts.staged++
  if(line[3]!=='.')counts.unstaged++
 }
 return {counts,countUnit:'Git entries; untracked and ignored directories can be grouped',generatedUntracked,generatedUntrackedTruncated:counts.generatedUntracked>generatedUntracked.length,clean:!counts.staged&&!counts.unstaged&&!counts.untracked&&!counts.unmerged}
}
function worktreeState(root,tree,r){
 if(!tree.path||tree.bare||tree.prunable)return {available:false}
 try{
  projectRoot(tree.path)
  if(g(tree.path,['rev-parse','--show-toplevel']).trim()!==tree.path)return {available:false}
  const common=p=>fs.realpathSync(path.resolve(p,g(p,['rev-parse','--git-common-dir']).trim()))
  if(common(tree.path)!==common(root))return {available:false}
  if(revision(tree.path)!==tree.head)return {available:false,reason:'head_changed'}
  const operations=['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','BISECT_LOG','sequencer']
  const inProgress=operations.filter(name=>fs.existsSync(path.resolve(tree.path,g(tree.path,['rev-parse','--git-path',name]).trim())))
  return {...stateCounts(tree.path,r),available:true,inProgress}
 }catch{return {available:false}}
}
function targetTree(root,p){
 if(typeof p!=='string'||p.length>1200||controls.test(p))throw Error('Choose an exact path from the registered linked-worktree list.')
 const hit=worktreeRecords(root).find(x=>x.path===p)
 if(!hit)throw Error('That path is not a visible linked worktree in this repository.')
 return hit
}
async function readRemote(repo,branch,limit){
 // Run outside the checkout with no local, system or global Git configuration.
 const cwd=fs.mkdtempSync(path.join(os.tmpdir(),'mastermind-read-refs-'))
 try{
  const args=['-c','credential.helper=','-c','credential.helper=!/opt/homebrew/bin/gh auth git-credential',
   '-c','protocol.allow=never','-c','protocol.https.allow=always','-c','http.followRedirects=false',
   'ls-remote','--heads','--refs','https://github.com/'+repo+'.git',...(branch?['refs/heads/'+branch]:[])]
  const {stdout}=await run('/usr/bin/git',args,{cwd,env:{...gitEnv,PATH:'/opt/homebrew/bin:/usr/bin:/bin',GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'},
   timeout:18000,maxBuffer:2*1024*1024})
  const values=stdout.trim().split('\n').filter(Boolean).map(l=>{
   const [head,ref,...extra]=l.split('\t')
   if(extra.length||!hash.test(head)||!ref?.startsWith('refs/heads/')||!refName(ref)||branch&&ref!=='refs/heads/'+branch)throw Error('Invalid remote branch response.')
   return {head,branch:ref.slice(11)}
  })
  return {branches:values.slice(0,limit),truncated:values.length>limit}
 }catch{throw Error('The configured GitHub origin did not return verifiable branch refs within the inspection budget. No refs were changed.')}
 finally{fs.rmSync(cwd,{recursive:true,force:true})}
}
function exactOrigin(root,r){
 if(!repoName.test(r.githubOrigin??''))throw Error('No approved GitHub origin is bound to this source.')
 let url
 try{url=g(root,['remote','get-url','--push','origin']).trim()}catch{throw Error('The approved GitHub origin is no longer configured.')}
 const cur=url.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1]?.toLowerCase()
 if(cur!==r.githubOrigin.toLowerCase())throw Error('The GitHub origin changed since activation. No remote request was made.')
 return cur
}
export async function inspectAdvancedGit(r,a,{remoteRead=readRemote,canInspect=()=>false}={}){
 const root=repository(r),base={sourceId:r.id,mode:a?.mode,readOnly:true}
 if(a?.mode==='stashes'){
  keys(a,'stashes',[],['limit'])
  const limit=limitArg(a.limit,20,50)
  const lines=g(root,['stash','list','-n',String(limit+1),'--format=%H%x00%gd%x00%ct']).trim().split('\n').filter(Boolean)
  const stashes=lines.slice(0,limit).map(l=>{
   const [commit,selector,time]=l.split('\0')
   if(!hash.test(commit)||!/^stash@\{\d+\}$/.test(selector)||!/^\d{1,12}$/.test(time))throw Error('Invalid stash metadata.')
   return {commit,selector,createdAt:new Date(Number(time)*1000).toISOString()}
  })
  return {...base,stashes,truncated:lines.length>limit,metadataOnly:true}
 }
 if(a?.mode==='worktrees'){
  keys(a,'worktrees',[],['worktreePath','limit'])
  if(a.worktreePath!==undefined){
   if(a.limit!==undefined)throw Error('Use limit for the worktree list, not one exact path.')
   const tree=targetTree(root,a.worktreePath)
   return {...base,worktree:{...tree,status:worktreeState(root,tree,r)}}
  }
  const limit=limitArg(a.limit,15,30),rows=worktreeRecords(root)
  return {...base,total:rows.length,rows:rows.slice(0,limit),truncated:rows.length>limit,statusAvailableByExactPath:true}
 }
 if(a?.mode==='compare'){
  keys(a,'compare',['left','right'],['limit'])
  return {...base,...compare(root,a.left,a.right,limitArg(a.limit,30,50))}
 }
 if(a?.mode==='file_delta'){
  keys(a,'file_delta',['left','right','path'],['leftRef','rightRef','offset','limit'])
  return {...base,...fileDelta(root,r,a,canInspect)}
 }
 if(a?.mode==='changed_paths'){
  keys(a,'changed_paths',['left','right'],['leftRef','rightRef','pathPrefix','offset','limit','inventoryDigest'])
  return {...base,...changedHistoryPaths(root,r,a,canInspect)}
 }
 if(a?.mode==='remote_refs'){
  keys(a,'remote_refs',[],['branch','limit'])
  if(a.branch!==undefined&&!refName(a.branch))throw Error('Choose a literal GitHub branch name, without a wildcard.')
  const limit=limitArg(a.limit,30,100),origin=exactOrigin(root,r)
  const out=await remoteRead(origin,a.branch,limit)
  if(exactOrigin(root,r)!==origin)throw Error('The GitHub origin changed during inspection.')
  return {...base,origin,source:'github_ls_remote',checkedAt:new Date().toISOString(),localRefsChanged:false,...out}
 }
 if(a?.mode==='retirement'){
  const retainedInput=retirementRevision(a)
  const tree=targetTree(root,a.worktreePath),retained=revision(root,retainedInput),status=worktreeState(root,tree,r)
  const blockers=[]
  if(tree.current)blockers.push('current_checkout')
  if(tree.locked)blockers.push('locked')
  if(!status.available)blockers.push('status_not_verified')
  else{
   if(!status.clean)blockers.push('uncommitted_or_untracked_changes')
   if(status.counts.ignored)blockers.push('ignored_content_present')
   if(status.inProgress.length)blockers.push('git_operation_in_progress')
  }
  const shallow=g(root,['rev-parse','--is-shallow-repository']).trim()==='true'
  if(shallow)blockers.push('shallow_history')
  const knownHead=typeof tree.head==='string'&&hash.test(tree.head)
  const reachable=knownHead&&ancestor(root,tree.head,retained)
  if(!reachable)blockers.push('head_not_reachable_from_retained_commit')
  const ancestry={status:shallow?'shallow_history':!knownHead?'worktree_head_unavailable':reachable?'reachable':'not_reachable'}
  let patchEquivalence={status:'not_evaluated',reason:ancestry.status}
  if(!shallow&&knownHead){
   if(reachable)patchEquivalence={status:'not_needed',reason:'worktree_head_is_ancestor'}
   else try{
    const divergence=compare(root,tree.head,retained,1)
    if(divergence.patchComparison.status==='evaluated'){
     const left=divergence.patchComparison.left
     patchEquivalence={status:'evaluated',method:'git_cherry_non_merge_patch_ids',
      worktreeOnlyCommits:divergence.leftOnly,nonMergeCommitsEvaluated:left.nonMergeCommits,
      patchEquivalentCommits:left.matched,nonEquivalentCommits:left.nonMergeCommits-left.matched,
      commitsNotEvaluated:divergence.leftOnly-left.nonMergeCommits}
    }else patchEquivalence=divergence.patchComparison
   }catch{patchEquivalence={status:'not_evaluated',reason:'inspection_unavailable'}}
  }
  const evidence={ancestry,patchEquivalence,
   uncommittedChanges:{status:!status.available?'not_verified':status.clean?'none_found':'present'},
   filesystemOwnership:{status:status.available?'local_process_owner_verified':'not_verified'},
   activeOwnership:{status:'not_verified'},recovery:{status:'not_verified'}}
  return {...base,worktree:{...tree,status},retained,passesPreflight:!blockers.length,blockers,evidence,
   note:'Local worktree preflight only, not permission to retire. Separately verify active ownership and a recoverable backup. Patch equivalence does not remove an ancestry blocker. No deletion, stash, branch removal, or remote action was performed.'}
 }
 throw Error('Choose stashes, worktrees, compare, file_delta, changed_paths, remote_refs, or retirement.')
}
function committedBlob(root,commit,p,maxBytes,{allowMissing=false,localOnly=false}={}){
 const opts=localOnly?{env:{...gitEnv,GIT_ALLOW_PROTOCOL:''}}:{}
 const entry=g(root,['--literal-pathspecs','ls-tree','-z',commit,'--',p],opts)
 if(!entry&&allowMissing)return null
 const match=entry.match(/^(100644|100755) blob ([a-f0-9]{40}(?:[a-f0-9]{24})?)\t([^\0]+)\0$/)
 if(!match||match[3]!==p)throw Error('The file is missing at this revision or is not an ordinary committed file.')
 const size=Number(g(root,['cat-file','-s',match[2]],opts).trim())
 if(!Number.isSafeInteger(size)||size<0||size>maxBytes)throw Error('The committed file exceeds the inspection byte limit.')
 const bytes=g(root,['cat-file','blob',match[2]],{...opts,encoding:'buffer',maxBuffer:maxBytes+1024})
 if(bytes.length!==size||bytes.includes(0))throw Error('The committed file is not bounded UTF-8 text.')
 let data
 try{data=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)}catch{throw Error('The committed file is not valid UTF-8 text.')}
 return {data,size,sha256:sha(bytes),blob:match[2],bytes,mode:match[1]}
}

const historyMaxBytes=256*1024
const privateEvidence=/^refs\/mastermind\/remote\/[a-f0-9]{40}$/
const namedEvidence=/^refs\/(?:heads|remotes|tags)\/.+$/
const historyControl=/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u202a-\u202e\u2066-\u2069]|\r(?!\n)/u
const historyEnv={...gitEnv,GIT_ALLOW_PROTOCOL:''}
const unsafeHistoryText=t=>dangerousText.test(t)||credentialFinding(t)!==null||/\b(?:Bearer|Basic)\s+[a-z0-9._+/=-]{8,}/i.test(t)
function historyGit(root,args,opts={}){
 return g(root,args,{env:historyEnv,...opts})
}
function historyAnchor(root,ref){
 if(typeof ref!=='string'||ref!=='HEAD'&&(!refName(ref)||unsafeHistoryText(ref)||!namedEvidence.test(ref)&&!privateEvidence.test(ref)))
  throw Error('Choose HEAD or an exact local branch, remote-tracking, tag, or Mastermind fetch evidence ref.')
 let tip
 try{tip=historyGit(root,['rev-parse','--verify','--end-of-options',ref+'^{commit}']).trim()}
 catch{throw Error('The evidence ref is not available locally; no fetch was performed.')}
 if(!hash.test(tip))throw Error('The local evidence ref did not resolve to a commit.')
 return tip
}
function historyEvidence(root,commit,anchor){
 if(typeof commit!=='string'||!hash.test(commit))throw Error('Use full exact commit SHAs for the two historical file versions.')
 const tip=historyAnchor(root,anchor)
 try{
  if(historyGit(root,['cat-file','-t',commit]).trim()!=='commit')throw Error('not a commit')
  historyGit(root,['merge-base','--is-ancestor',commit,tip])
 }catch{throw Error('The requested exact commit is not reachable from its local evidence ref; no fetch was performed.')}
 return {commit,ref:anchor,tip}
}
function historyPathAllowed(r,p,canInspect){
 return typeof p==='string'&&p.length<=400&&!controls.test(p)&&!p.includes('\\')&&!unsafeHistoryText(p)&&
  !p.split('/').some(s=>!s||s==='.'||s==='..'||protectPath.test(s))&&canInspect(r,p,true)
}
function ordinaryHistoryLeaf(r,p){
 try{
  const current=fs.lstatSync(path.join(r.root,p))
  return current.isFile()&&!current.isSymbolicLink()&&current.nlink===1
 }catch(e){return e.code==='ENOENT'}
}
function literalHistoryPath(r,p,canInspect){
 if(!historyPathAllowed(r,p,canInspect))throw Error('Choose one literal ordinary file within the approved project scope.')
 if(!ordinaryHistoryLeaf(r,p))throw Error('The current path is linked, or not an ordinary project file.')
}
function historyBlob(root,commit,p){
 const b=committedBlob(root,commit,p,historyMaxBytes,{allowMissing:true,localOnly:true})
 if(b&&(historyControl.test(b.data)||unsafeHistoryText(b.data)))
  throw Error('A committed file contains possible credentials or unsafe control characters; no historical content was returned.')
 return b
}
function exactHistoryDiff(left,right){
 const temp=fs.mkdtempSync(path.join(os.tmpdir(),'mastermind-historical-file-'))
 try{
  for(const [name,blob] of [['left',left],['right',right]])
   fs.writeFileSync(path.join(temp,name),blob?.bytes??Buffer.alloc(0),{flag:'wx',mode:0o600})
  const args=['--no-replace-objects','--git-dir=/dev/null','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
   '-c','protocol.allow=never','-c','diff.algorithm=myers','diff','--no-index','--no-ext-diff','--no-textconv','--no-renames',
   '--no-color','--no-prefix','--no-indent-heuristic','--unified=3','--','left','right']
  let raw
  try{raw=execFileSync('/usr/bin/git',args,{cwd:temp,env:historyEnv,encoding:'utf8',timeout:4000,maxBuffer:2*1024*1024,stdio:['ignore','pipe','pipe']})}
  catch(e){if(e.status!==1||e.signal||e.stderr?.trim()||typeof e.stdout!=='string')throw Error('The historical diff exceeded its execution budget or did not verify.');raw=e.stdout}
  if(!raw)return []
  const rows=raw.split('\n')
  if(rows.at(-1)==='')rows.pop()
  const header=/^(@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)(?: .*)?$/su
  const first=rows.findIndex(s=>header.test(s))
  if(first<0||rows.slice(first).some(s=>!header.test(s)&&!/^(?:[ +\-].*|\\ No newline at end of file)$/su.test(s)))
   throw Error('The historical diff did not produce bounded plain-text hunks.')
  // The coordinate header is evidence; omit Git’s optional unrelated section label.
  return rows.slice(first).map(s=>s.match(header)?.[1]??s)
 }finally{fs.rmSync(temp,{recursive:true,force:true})}
}
function fileDelta(root,r,a,canInspect){
 literalHistoryPath(r,a.path,canInspect)
 const offset=Object.hasOwn(a,'offset')?a.offset:0,limit=limitArg(a.limit,60,120)
 if(!Number.isSafeInteger(offset)||offset<0||offset>524288)throw Error('Use a diff-line offset from 0 to 524288.')
 const left=historyEvidence(root,a.left,Object.hasOwn(a,'leftRef')?a.leftRef:'HEAD'),
  right=historyEvidence(root,a.right,Object.hasOwn(a,'rightRef')?a.rightRef:'HEAD')
 let l,b
 try{l=historyBlob(root,left.commit,a.path);b=historyBlob(root,right.commit,a.path)}
 catch(e){if(typeof e.status==='number'||e.signal)throw Error('The local historical file object could not be verified; no fetch was performed.');throw e}
 if(!l&&!b)throw Error('No ordinary committed file exists at this exact path in either revision.')
 const status=!l?'added':!b?'deleted':l.blob!==b.blob?'modified':l.mode!==b.mode?'mode_changed':'unchanged'
 const diff=(l?.blob!==b?.blob)?exactHistoryDiff(l,b):[]
 const lines=[]
 let bytes=0,next=offset
 while(next<diff.length&&lines.length<limit){
  const row=diff[next],line=row.slice(0,1200)
  const text=line.length&&/[\uD800-\uDBFF]$/u.test(line)?line.slice(0,-1):line
  const n=Buffer.byteLength(text)
  if(bytes+n>12000)break
  lines.push({line:next+1,text,...(text!==row?{lineTruncated:true}:{})});bytes+=n;next++
 }
 literalHistoryPath(r,a.path,canInspect)
 if(historyAnchor(root,left.ref)!==left.tip||historyAnchor(root,right.ref)!==right.tip)
  throw Error('A local evidence ref changed during inspection. Retry with newly reviewed commits.')
 const evidence=(side,blob)=>({...side,file:blob?{blob:blob.blob,sha256:blob.sha256,mode:blob.mode,size:blob.size}:null})
 return {path:a.path,status,left:evidence(left,l),right:evidence(right,b),offset,lines,totalDiffLines:diff.length,
  nextOffset:next<diff.length?next:null,historyOnly:true,noRenameDetection:true,applicablePatch:false,networkUsed:false}
}

const maxHistoricalEntries=6000
const historyInventoryDigest=/^[a-f0-9]{64}$/
const historyRawRecord=/^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}(?:[a-f0-9]{24})?) ([a-f0-9]{40}(?:[a-f0-9]{24})?) ([ADMT])$/
const historyNameInvisible=/\p{Cf}/u
const historyOrdinaryMode=m=>m==='100644'||m==='100755'
function historyInventoryScope(p,r,canInspect){
 return !historyNameInvisible.test(p)&&p.split('/').length<=32&&historyPathAllowed(r,p,canInspect)
}
function historyInventoryRecords(root,left,right,prefix,r,canInspect){
 const overBudget=()=>Error('The historical inventory exceeded its read budget. Narrow it with one literal approved pathPrefix; no partial inventory was returned.')
 const corrupt=()=>Error('The local historical tree comparison did not verify; no fetch was performed.')
 let raw
 try{
  raw=historyGit(root,['--literal-pathspecs','diff-tree','--raw','-z','--no-renames','--no-commit-id','--no-abbrev','--no-ext-diff',
   '--no-textconv','-r',left,right,'--',...(prefix?[prefix]:[])],{encoding:'buffer',timeout:6000,maxBuffer:4*1024*1024})
 }catch(e){if(e.code==='ENOBUFS'||e.code==='ETIMEDOUT'||e.signal||e.message?.includes('time or output budget'))throw overBudget();throw corrupt()}
 const start=performance.now(),rows=[],seen=new Set(),decode=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true})
 const withheld={protected:false,unsupported:false}
 for(let i=0,count=0;i<raw.length;){
  if(++count>maxHistoricalEntries||count%32===0&&performance.now()-start>4500)throw overBudget()
  const metaEnd=raw.indexOf(0,i),pathEnd=metaEnd===-1?-1:raw.indexOf(0,metaEnd+1)
  if(metaEnd===-1||pathEnd===-1||pathEnd===metaEnd+1||metaEnd-i>175)throw corrupt()
  const meta=raw.subarray(i,metaEnd).toString('latin1').match(historyRawRecord),rawPath=raw.subarray(metaEnd+1,pathEnd)
  i=pathEnd+1
  if(!meta)throw corrupt()
  const [,lMode,rMode,lOid,rOid,state]=meta
  if(lOid.length!==left.length||rOid.length!==right.length)throw corrupt()
  const lMissing=lMode==='000000',rMissing=rMode==='000000'
  if(lMissing!==/^0+$/.test(lOid)||rMissing!==/^0+$/.test(rOid)||lMissing&&rMissing||
     (state==='A')!==lMissing||(state==='D')!==rMissing||lMode===rMode&&lOid===rOid)throw corrupt()
  if(rawPath.length>1600){withheld.unsupported=true;continue}
  let p
  try{p=decode.decode(rawPath)}catch{withheld.unsupported=true;continue}
  if(prefix&&p!==prefix&&!p.startsWith(prefix+'/'))throw corrupt()
  if(seen.has(p))throw corrupt()
  seen.add(p)
  if(!historyInventoryScope(p,r,canInspect)){withheld.protected=true;continue}
  if(!lMissing&&!historyOrdinaryMode(lMode)||!rMissing&&!historyOrdinaryMode(rMode)||!ordinaryHistoryLeaf(r,p)){
   withheld.unsupported=true;continue
  }
  const status=lMissing?'added':rMissing?'deleted':lOid===rOid?'mode_changed':'modified'
  rows.push({path:p,status,leftMode:lMissing?null:lMode,rightMode:rMissing?null:rMode,
   leftBlob:lMissing?null:lOid,rightBlob:rMissing?null:rOid})
 }
 return {rows:rows.sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0),withheld:{...withheld,any:withheld.protected||withheld.unsupported}}
}
function changedHistoryPaths(root,r,a,canInspect){
 const limit=limitArg(a.limit,40,100),offset=Object.hasOwn(a,'offset')?a.offset:0
 if(!Number.isSafeInteger(offset)||offset<0||offset>maxHistoricalEntries)throw Error('Use an inventory offset from 0 to '+maxHistoricalEntries+'.')
 if((offset>0||Object.hasOwn(a,'inventoryDigest'))&&(typeof a.inventoryDigest!=='string'||!historyInventoryDigest.test(a.inventoryDigest)))
  throw Error('Use the exact inventoryDigest from the first page when requesting another page.')
 const prefix=Object.hasOwn(a,'pathPrefix')?a.pathPrefix:null
 if(Object.hasOwn(a,'pathPrefix')){
  if(typeof prefix!=='string'||!historyInventoryScope(prefix,r,canInspect))throw Error('Use one literal pathPrefix within the approved project scope.')
  // Check the prefix itself as a traversal anchor as well as each returned leaf.
  try{const x=fs.lstatSync(path.join(root,prefix));if(x.isSymbolicLink()||!x.isDirectory()&&(!x.isFile()||x.nlink!==1))throw Error('non-ordinary')}
  catch(e){if(e.code!=='ENOENT')throw Error('The requested pathPrefix is linked or not an ordinary project path.')}
 }
 const left=historyEvidence(root,a.left,Object.hasOwn(a,'leftRef')?a.leftRef:'HEAD'),
  right=historyEvidence(root,a.right,Object.hasOwn(a,'rightRef')?a.rightRef:'HEAD')
 const {rows:all,withheld}=historyInventoryRecords(root,left.commit,right.commit,prefix,r,canInspect)
 const inventoryDigest=sha(JSON.stringify({version:2,sourceId:r.id,identity:r.identity,left,right,prefix,all,withheld}))
 if(a.inventoryDigest!==undefined&&a.inventoryDigest!==inventoryDigest)
  throw Error('The local evidence refs or visible inventory changed. Restart at offset 0 with newly reviewed commits.')
 if(offset>all.length)throw Error('The requested offset exceeds the visible inventory.')
 const rows=[]
 let next=offset,bytes=0
 while(next<all.length&&rows.length<limit){
  const row=all[next],n=Buffer.byteLength(JSON.stringify(row))+1
  if(bytes+n>16000)break
  if(!historyInventoryScope(row.path,r,canInspect)||!ordinaryHistoryLeaf(r,row.path))
   throw Error('The approved path scope changed during inspection. Retry at offset 0.')
  rows.push(row);bytes+=n;next++
 }
 if(historyAnchor(root,left.ref)!==left.tip||historyAnchor(root,right.ref)!==right.tip)
  throw Error('A local evidence ref changed during inspection. Retry with newly reviewed commits.')
 return {left,right,pathPrefix:prefix,inventoryDigest,offset,visibleCount:all.length,rows,
  nextOffset:next<all.length?next:null,withheld,scopeComplete:!withheld.any,pageComplete:next>=all.length,
  historyOnly:true,metadataOnly:true,noRenameDetection:true,networkUsed:false,
  scope:'Approved ordinary paths only; withheld paths and blob identities are never returned or counted. pageComplete marks the final visible page; scopeComplete means there were no withheld paths.'}
}
function workflowLines(data){
 let key=false,block=-1
 return data.split(/\r?\n/).map(line=>{
  if(/-----BEGIN [^-]*PRIVATE KEY-----/.test(line))key=true
  if(key){if(/-----END [^-]*PRIVATE KEY-----/.test(line))key=false;return '[possible credential removed]'}
  const indent=line.match(/^ */)[0].length
  if(block>=0){
   if(!line.trim()||indent>block)return '[possible credential removed]'
   block=-1
  }
  if(/^\s*[^:#]*(?:token|secret|password|credential|api[_-]?key|private[_-]?key|auth)[^:#]*:\s*[|>][-+0-9]*\s*$/i.test(line)){block=indent;return '[possible credential removed]'}
  if(dangerousText.test(line))return '[possible credential removed]'
  return line.replace(yamlControls,'[control removed]')
 })
}
const safeVersion=x=>typeof x==='string'&&x.length<=100&&/^v?\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(x)&&!dangerousText.test(x)?x:null
const safeRange=x=>typeof x==='string'&&x.length<=128&&/^[a-zA-Z0-9.^~*|<>= +-]+$/.test(x)&&!dangerousText.test(x)?x:null
export function inspectRepositoryArtifact(r,a,{canInspect=()=>false}={}){
 const root=repository(r)
 if(a?.mode==='workflow'){
  keys(a,'workflow',['path'],['revision','startLine','endLine'])
  if(typeof a.path!=='string'||!/^\.github\/workflows\/[A-Za-z0-9][A-Za-z0-9_.-]{0,119}\.ya?ml$/.test(a.path)||
     protectPath.test(path.basename(a.path)))throw Error('Choose an exact ordinary committed file under .github/workflows.')
  const commit=revision(root,a.revision),{data,size,sha256,blob}=committedBlob(root,commit,a.path,512*1024)
  const all=workflowLines(data)
  if(all.at(-1)==='')all.pop()
  const start=limitArg(a.startLine,1,100000,'startLine'),end=limitArg(a.endLine,start+59,100059,'endLine')
  if(end<start||end-start>=120)throw Error('Choose a workflow window of 1–120 lines.')
  const lines=[]
  let total=0,i=start-1
  while(i<all.length&&i<end){
   const full=all[i],text=full.slice(0,1200),bytes=Buffer.byteLength(text,'utf8')
   if(total+bytes>12000)break
   lines.push({line:i+1,text,...(text!==full?{lineTruncated:true}:{})})
   total+=bytes;i++
  }
  return {sourceId:r.id,mode:a.mode,path:a.path,commit,size,sha256,blob,totalLines:all.length,lines,nextLine:i<all.length?i+1:null,readOnly:true}
 }
 if(a?.mode==='lockfile'){
  keys(a,'lockfile',['path'],['revision','packages','offset','limit'])
  if(typeof a.path!=='string'||!/^([A-Za-z0-9_][A-Za-z0-9_.-]{0,100}\/)*(?:package-lock\.json|npm-shrinkwrap\.json)$/.test(a.path)||
     a.path.split('/').some(s=>protectPath.test(s))||!canInspect(r,a.path))throw Error('Choose a package-lock.json or npm-shrinkwrap.json in the approved project scope.')
  const wanted=a.packages
  if(wanted!==undefined&&(!Array.isArray(wanted)||!wanted.length||wanted.length>15||new Set(wanted).size!==wanted.length||
      wanted.some(x=>typeof x!=='string'||x.length>130||!packageName.test(x))))throw Error('Choose up to 15 exact npm package names.')
  const start=a.offset??0
  if(!Number.isSafeInteger(start)||start<0||start>100000)throw Error('Use an offset from 0 to 100000.')
  const limit=limitArg(a.limit,30,100),commit=revision(root,a.revision)
  const {data,size,sha256,blob}=committedBlob(root,commit,a.path,8*1024*1024)
  let parsed
  try{parsed=JSON.parse(data.replace(/^\uFEFF/,''))}catch{throw Error('This lockfile is not valid JSON.')}
  if(![2,3].includes(parsed?.lockfileVersion)||!parsed.packages||Array.isArray(parsed.packages)||typeof parsed.packages!=='object')
   throw Error('Structured inspection supports npm lockfile versions 2 and 3.')
  const entries=[]
  const wantedSet=wanted?new Set(wanted):null,found=new Set()
  const fieldPath=/^(?:[a-z0-9][a-z0-9._@-]*|@[a-z0-9][a-z0-9._-]*)(?:\/(?:[a-z0-9][a-z0-9._@-]*|@[a-z0-9][a-z0-9._-]*))*$/i
  for(const [p,row] of Object.entries(parsed.packages)){
   if(!p||p.length>300||!fieldPath.test(p)||!row||Array.isArray(row)||typeof row!=='object'||dangerousText.test(p))continue
   const name=p.split('node_modules/').at(-1)
   if(!packageName.test(name)||wantedSet&&!wantedSet.has(name))continue
   found.add(name)
   entries.push({name,path:p,version:safeVersion(row.version),nodeEngine:safeRange(row.engines?.node),npmEngine:safeRange(row.engines?.npm),
    dev:row.dev===true,optional:row.optional===true,peer:row.peer===true,link:row.link===true,
    integrityPinned:typeof row.integrity==='string'&&/^sha(?:1|256|384|512)-[a-z0-9+/=]+(?:\s|$)/i.test(row.integrity),
    resolvedKind:typeof row.resolved==='string'?(/^https:\/\/registry\.npmjs\.org\//i.test(row.resolved)?'public_npm':'other'):'absent'})
  }
  return {sourceId:r.id,mode:a.mode,path:a.path,commit,size,sha256,blob,lockfileVersion:parsed.lockfileVersion,matched:entries.length,
   missingPackages:wanted?.filter(n=>!found.has(n))??[],entries:entries.slice(start,start+limit),
   nextOffset:start+limit<entries.length?start+limit:null,readOnly:true}
 }
 throw Error('Choose workflow or lockfile.')
}
