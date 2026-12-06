import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {cleanText,git,projectRoot} from '../mastermind-mcp/trust.mjs'
import {CommitScopeError} from './chat-structural-git.mjs'

const oid=/^[a-f0-9]{40}$/
const reviewPattern=/^mastermind\/review\/[a-z0-9][a-z0-9-]{0,62}$/
const sourceRef=/^refs\/heads\/[A-Za-z0-9_.\/-]+$/
const env={PATH:'/usr/bin:/bin',HOME:'/var/empty',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',
 GIT_CONFIG_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_GRAFT_FILE:'/dev/null',
 GIT_AUTHOR_NAME:'Mastermind Workbench',GIT_AUTHOR_EMAIL:'mastermind@localhost.invalid',
 GIT_COMMITTER_NAME:'Mastermind Workbench',GIT_COMMITTER_EMAIL:'mastermind@localhost.invalid'}
const guard=['--no-replace-objects','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','core.protectHFS=true',
 '-c','core.protectNTFS=true','-c','protocol.allow=never','-c','protocol.file.allow=always','-c','maintenance.auto=false']
const limit=256*1024
const secret=/-----BEGIN .*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{10,}|(?:api.?key|password|token|secret)\s*[:=]\s*['"]?[A-Za-z0-9_./+-]{20,}/i
const absent=file=>{try{fs.lstatSync(file);return false}catch(e){if(e.code==='ENOENT')return true;throw e}}
const lines=s=>s.split('\0').filter(Boolean)
const sameList=(a,b)=>a.length===b.length&&JSON.stringify([...a].sort())===JSON.stringify([...b].sort())
const fail=(code,message,details)=>new CommitScopeError('candidate_'+code,message,details)

function local(root,args,opts={}){
 return git(root,[...guard,...args],{env,maxBuffer:8*1024*1024,...opts})
}
function buffer(root,args,opts={}){
 return local(root,args,{encoding:'buffer',...opts})
}
function head(root){return local(root,['rev-parse','--verify','HEAD^{commit}']).trim()}
function namedRef(root){
 try{
  const ref=local(root,['symbolic-ref','HEAD']).trim()
  if(sourceRef.test(ref))return ref
 }catch{}
 throw fail('branch_required','The checked-out parent and candidate must each have an ordinary local branch.')
}
function validateRepo(r){
 if(!r||r.kind!=='repo'||r.readmeOnly||r.identity?.topLevelOnly)throw fail('source_denied','Choose currently active writable repository sources.')
 const actual=projectRoot(r.root)
 if(actual.device!==r.identity?.device||actual.inode!==r.identity?.inode)
  throw fail('source_changed','Repository identity changed. Nothing was integrated.')
 const dir=path.join(r.root,'.git')
 if(absent(dir)||!fs.lstatSync(dir).isDirectory()||fs.realpathSync(dir)!==dir||
    local(r.root,['rev-parse','--show-toplevel']).trim()!==r.root||
    local(r.root,['rev-parse','--absolute-git-dir']).trim()!==dir)
  throw fail('checkout_unsupported','Integration requires ordinary Git checkouts with their own Git directories.')
 return dir
}
function clean(r,dir,label){
 if(['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','AM_HEAD','sequencer','BISECT_LOG'].some(x=>!absent(path.join(dir,x))))
  throw fail('git_in_progress',label+' has a Git operation in progress. Nothing was integrated.')
 try{
  // Reject configured file filters instead of permitting status to invoke them.
  local(r.root,['config','--get-regexp','^filter\\..*\\.(clean|process|smudge|required)$'])
  throw fail('configured_filter',label+' has configured Git filters, which are outside integration scope.')
 }catch(e){if(e.status!==1)throw e}
 const masked=lines(local(r.root,['ls-files','-v','-z'])).some(x=>/^[a-zS] /.test(x))
 if(masked||local(r.root,['status','--porcelain=v1','-z','--untracked-files=normal','--ignore-submodules=none']))
  throw fail('dirty_checkout',label+' must have a clean, fully visible index and working tree. Nothing was integrated.')
}
function requireAncestor(root,base,tip,label){
 try{local(root,['merge-base','--is-ancestor',base,tip])}
 catch{throw fail('ancestry_mismatch',label+' does not descend from the candidate’s recorded base. Nothing was integrated.')}
}
function entry(root,sha,file){
 const out=local(root,['--literal-pathspecs','ls-tree','-z',sha,'--',file])
 if(!out)return null
 const m=out.match(/^(100644|100755) blob ([a-f0-9]{40})\t([^\0]+)\0$/)
 if(!m||m[3]!==file)throw fail('path_type','Integration supports only exact ordinary files, not directories, links or submodules.',{path:file})
 return {mode:m[1],blob:m[2]}
}
function textBlob(root,item,file){
 if(!item)return
 const size=Number(local(root,['cat-file','-s',item.blob]))
 if(!Number.isSafeInteger(size)||size>limit)throw fail('path_size','A scoped file exceeds the 256 KiB integration limit.',{path:file,maxBytes:limit})
 const bytes=buffer(root,['cat-file','blob',item.blob])
 let text
 try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)}catch{}
 if(text===undefined||bytes.includes(0))throw fail('non_text','Scoped integration supports UTF-8 text files only.',{path:file})
 if(secret.test(text))throw fail('possible_credential','A scoped file may contain a credential. Nothing was integrated.',{path:file})
}
const equal=(a,b)=>a===b||Boolean(a&&b&&a.mode===b.mode&&a.blob===b.blob)
function changed(root,a,b){return lines(local(root,['diff-tree','--no-commit-id','--no-renames','--name-only','-z','-r',a,b]))}
function noCaseCollision(root,indexEnv,files){
 const key=s=>s.normalize('NFD').toLowerCase()
 const expected=new Map()
 for(const {path:p,after} of files)if(after){
  const parts=p.split('/')
  for(let i=1;i<=parts.length;i++){
   const x=parts.slice(0,i).join('/'),fold=key(x),old=expected.get(fold)
   if(old&&old!==x)throw fail('case_collision','The proposed review tree has conflicting path names.')
   expected.set(fold,x)
  }
 }
 if(!expected.size)return
 for(const p of lines(local(root,['ls-files','-z'],{env:indexEnv}))){
  const parts=p.split('/')
  for(let i=1;i<=parts.length;i++){
   const x=parts.slice(0,i).join('/'),wanted=expected.get(key(x))
   if(wanted&&wanted!==x)throw fail('case_collision','The proposed review tree has conflicting path names.')
  }
 }
}

export async function integrateWorkbenchCandidate({find,canWrite,approval,sourceId,candidateSourceId,candidateCommit,expectedParentHead,reviewBranch,paths}){
 if(typeof sourceId!=='string'||typeof candidateSourceId!=='string'||candidateSourceId===sourceId||
    typeof candidateCommit!=='string'||typeof expectedParentHead!=='string'||!oid.test(candidateCommit)||!oid.test(expectedParentHead)||
    typeof reviewBranch!=='string'||!reviewPattern.test(reviewBranch))
  throw fail('invalid_request','Provide exact candidate and parent commits and a new mastermind/review/<slug> branch.')
 if(!Array.isArray(paths)||!paths.length||paths.length>12||new Set(paths).size!==paths.length||
    paths.some(p=>typeof p!=='string'||!p||p.length>400||p!==path.posix.normalize(p)||p.startsWith('/')||
      p.split('/').some(x=>!x||x==='.'||x==='..'||/^\.git$/i.test(x))||/[\\\x00-\x1f\x7f]/.test(p)))
  throw fail('invalid_scope','Choose 1 to 12 exact distinct ordinary project paths. Globs and implicit changes are not allowed.')
 const reviewRef='refs/heads/'+reviewBranch
 const p=find(sourceId), c=find(candidateSourceId)
 const parentDir=validateRepo(p)
 validateRepo(c)
 const base=c.candidate?.baseCommit
 if(p.candidate||c.candidate?.parentId!==sourceId||typeof base!=='string'||!oid.test(base)||p.root===c.root)
  throw fail('source_mismatch','This candidate did not come from the requested parent repository.')
 const pRef=namedRef(p.root), cRef=namedRef(c.root)
 const sameIdentity=(a,b)=>a.root===b.root&&a.identity.device===b.identity.device&&a.identity.inode===b.identity.inode

 function preflight(){
  const liveParent=find(sourceId), liveCandidate=find(candidateSourceId)
  if(!sameIdentity(liveParent,p)||!sameIdentity(liveCandidate,c)||
     liveCandidate.candidate?.parentId!==sourceId||liveCandidate.candidate?.baseCommit!==base)
   throw fail('source_changed','Repository mapping changed. Nothing was integrated.')
  const pDir=validateRepo(liveParent), cDir=validateRepo(liveCandidate)
  if(head(p.root)!==expectedParentHead||namedRef(p.root)!==pRef)
   throw fail('parent_moved','Parent HEAD or checked-out branch changed. Nothing was integrated.')
  if(head(c.root)!==candidateCommit||namedRef(c.root)!==cRef)
   throw fail('head_moved','Candidate HEAD or checked-out branch changed. Nothing was integrated.')
  if(paths.some(file=>!canWrite(liveParent,file,true)||!canWrite(liveCandidate,file,true)))
   throw fail('scope_denied','At least one requested path is protected or outside the active source.')
  let present=false
  try{local(p.root,['show-ref','--verify','--quiet',reviewRef]);present=true}catch(e){if(e.status!==1)throw e}
  if(present)throw fail('branch_exists','The review branch already exists. It will not be overwritten.')
  clean(liveParent,pDir,'Parent repository')
  clean(liveCandidate,cDir,'Candidate repository')
  if(cRef!=='refs/heads/mastermind-candidate'||local(c.root,['remote']).trim()||
     local(c.root,['rev-parse','--verify','refs/mastermind/base']).trim()!==base)
   throw fail('isolation_changed','Candidate checkout is no longer an isolated checkout of its recorded base.')
 }
 preflight()
 requireAncestor(p.root,base,expectedParentHead,'Parent HEAD')
 requireAncestor(c.root,base,candidateCommit,'Candidate HEAD')
 const actual=changed(c.root,base,candidateCommit)
 if(!sameList(paths,actual))
  throw fail('scope_mismatch','The candidate’s net changes do not exactly match the requested paths. Nothing was integrated.',{candidatePathCount:actual.length,requestedPathCount:paths.length})
 const plan=[]
 for(const file of paths){
  const before=entry(c.root,base,file), after=entry(c.root,candidateCommit,file), parent=entry(p.root,expectedParentHead,file)
  if(!equal(parent,before)&&!equal(parent,after))
   throw fail('conflict','The parent independently changed a selected path. Reconcile it before integration.',{path:file})
  if(!parent&&after){
   try{
    local(p.root,['check-ignore','--no-index','-q','--','./'+file])
    throw fail('ignored_path','The parent ignores a selected new path. Nothing was integrated.',{path:file})
   }catch(e){if(e.status!==1)throw e}
  }
  textBlob(c.root,after,file)
  textBlob(p.root,parent,file)
  if(!equal(parent,after))plan.push({path:file,after,change:!after?'deleted':!parent?'added':'modified'})
 }
 if(!plan.length)throw fail('no_changes','The parent already has all selected candidate changes.')

 const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'mastermind-review-'))
 const index=path.join(tmp,'review-index')
 const indexEnv={...env,GIT_INDEX_FILE:index}
 const fetchArgs=['fetch','--no-tags','--no-recurse-submodules','--no-write-fetch-head','--no-auto-maintenance']
 try{
  local(tmp,['init','--initial-branch=mastermind-preflight','--template='])
  local(tmp,[...fetchArgs,p.root,expectedParentHead])
  local(tmp,[...fetchArgs,c.root,candidateCommit])
  local(tmp,['read-tree',expectedParentHead],{env:indexEnv})
  for(const item of plan){
   try{
    if(item.after)local(tmp,['update-index','--add','--cacheinfo',item.after.mode,item.after.blob,item.path],{env:indexEnv})
    else local(tmp,['update-index','--force-remove','--',item.path],{env:indexEnv})
   }catch{throw fail('conflict','The review tree could not be prepared without a file/directory conflict.',{path:item.path})}
  }
  noCaseCollision(tmp,indexEnv,plan)
  const tree=local(tmp,['write-tree'],{env:indexEnv}).trim()
  const prepared=changed(tmp,expectedParentHead,tree)
  if(!sameList(prepared,plan.map(x=>x.path)))throw fail('scope_mismatch','The prepared review tree would change paths outside its exact scope.')
  const review=cleanText('Create a local candidate review branch? No checkout, push or deployment.\n\n'+
   'Parent source: '+(p.name??sourceId)+'\nParent branch: '+pRef.slice('refs/heads/'.length)+'\nParent commit: '+expectedParentHead+
   '\nCandidate source: '+(c.name??candidateSourceId)+'\nCandidate commit: '+candidateCommit+'\nReview branch: '+reviewBranch+'\n\n'+
   plan.map(x=>x.change+' '+x.path).join('\n'),2200)
  return await approval(review,()=>{
   preflight()
   const commit=local(tmp,['commit-tree',tree,'-p',expectedParentHead,'-m',
    'Integrate scoped Mastermind candidate for review','-m','Candidate-Commit: '+candidateCommit+'\nCandidate-Base: '+base]).trim()
   if(!oid.test(commit))throw fail('invalid_commit','The local review commit could not be prepared.')
   const lock=path.join(parentDir,'index.lock')
   let fd
   try{fd=fs.openSync(lock,'wx',0o600)}catch{throw fail('index_busy','Parent index is in use. Nothing was integrated.')}
   try{
    // Imports only objects. It never writes FETCH_HEAD, updates a ref, or runs maintenance.
    preflight()
    local(p.root,[...fetchArgs,tmp,commit])
    preflight()
    const txn='start\nverify HEAD '+expectedParentHead+
      '\ncreate '+reviewRef+' '+commit+'\nprepare\ncommit\n'
    try{local(p.root,['update-ref','--stdin','-m','Mastermind local candidate review'],{input:txn,stdio:['pipe','pipe','pipe']})}
    catch{throw fail('publish_conflict','The expected parent branch or review ref changed, or the Git reference transaction is unavailable. No review branch was overwritten.')}
    if(local(p.root,['show-ref','--verify','--hash',reviewRef]).trim()!==commit||
       head(p.root)!==expectedParentHead||namedRef(p.root)!==pRef||
       !sameList(changed(p.root,expectedParentHead,commit),prepared))
     throw fail('verification_failed','The review branch may exist, but verification could not complete. Inspect its actual state before retrying.')
    return {sourceId,candidateSourceId,candidateCommit,parentHead:expectedParentHead,reviewBranch,reviewCommit:commit,
     changes:plan.map(({path,change})=>({path,change})),status:'review_branch_created',verified:true,pushed:false,deployed:false}
   }finally{
    try{const a=fs.fstatSync(fd),b=fs.lstatSync(lock);if(a.ino===b.ino&&a.dev===b.dev)fs.unlinkSync(lock)}catch(e){if(e.code!=='ENOENT')throw e}
    finally{fs.closeSync(fd)}
   }
  })
 }catch(e){
  if(e instanceof CommitScopeError)throw e
  if('cmd' in e)throw fail('git_unavailable','The bounded local Git preparation failed; no existing branch was overwritten.')
  throw e
 }finally{fs.rmSync(tmp,{recursive:true,force:true})}
}
