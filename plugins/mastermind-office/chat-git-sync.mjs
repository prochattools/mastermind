import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {execFileSync,spawn} from 'node:child_process'
import {projectRoot,sha} from '../mastermind-mcp/trust.mjs'
import {assertOrdinaryGitText} from './chat-structural-git.mjs'

const gitPath='/usr/bin/git'
const oid=/^[a-f0-9]{40}$/
const name=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/
const refName=/^refs\/heads\/[A-Za-z0-9][A-Za-z0-9_./-]{0,119}$/
const ordinaryPath=/^[^\x00-\x1f\x7f\\\u202a-\u202e\u2066-\u2069]{1,400}$/u
const byteLimit=256*1024*1024
const noCredentialEnv={PATH:'/usr/bin:/bin',HOME:'/var/empty',LANG:'C',LC_ALL:'C',
 GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
 GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_GRAFT_FILE:'/dev/null',
 GIT_LITERAL_PATHSPECS:'1',GIT_ATTR_NOSYSTEM:'1'}
const guard=['--no-replace-objects','-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false',
 '-c','core.attributesFile=/dev/null','-c','core.protectHFS=true','-c','core.protectNTFS=true',
 '-c','protocol.allow=never','-c','maintenance.auto=false','-c','gc.auto=0',
 '-c','fetch.recurseSubmodules=false','-c','submodule.recurse=false','-c','core.quotePath=true']
const localFiles=['--no-tags','--no-recurse-submodules','--no-write-fetch-head','--no-auto-maintenance']
const allowedConfig=/^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks)|remote\.[A-Za-z0-9_.-]+\.(?:url|pushurl|fetch)|branch\..+\.(?:remote|merge|description|vscode-merge-base)|(?:user\.(?:email|name)|init\.defaultbranch))$/i
const gitOperationMarkers=['index.lock','HEAD.lock','ORIG_HEAD.lock','config.lock','packed-refs.lock','MERGE_HEAD','CHERRY_PICK_HEAD',
 'REVERT_HEAD','rebase-merge','rebase-apply','AM_HEAD','sequencer','BISECT_LOG','MERGE_AUTOSTASH']
const sharedStorageMarkers=['worktrees','commondir','objects/info/alternates','objects/info/http-alternates']
const unsupportedStorageMarkers=['info/grafts','info/sparse-checkout','info/attributes']
const actions={
 invalid_request:'Supply the current full local HEAD and expected GitHub branch SHA.',
 source_policy:'Choose an active ordinary writable repository with an approved GitHub origin.',
 checkout_unsupported:'Use a normal, non-shallow checkout with its own Git directory.',
 config_unsupported:'Inspect the repository Git configuration locally or use an ordinary clean clone.',
 origin_changed:'Have the owner review the exact fetch and push origin before reactivating.',
 upstream_required:'Configure this branch to track one origin branch and inspect its GitHub SHA.',
 git_busy:'Finish the other Git operation on Office and retry. Do not remove locks automatically.',
 shared_storage:'Use a separate full clone with private Git storage; keep the linked or shared checkout intact.',
 shallow_storage:'Use a separate full clone of the approved origin; keep the shallow checkout intact.',
 unsupported_storage:'Use a full ordinary checkout without local Git storage overrides.',
 local_head_changed:'Inspect local Git status and use the exact current HEAD.',
 dirty_checkout:'Preserve local changes and use a fully clean checkout; do not reset or discard files.',
 remote_head_changed:'Inspect the current GitHub branch SHA before retrying.',
 remote_unavailable:'Check the approved GitHub connection and Office GitHub sign-in.',
 fetch_budget:'Use a smaller clean clone or perform the large fetch locally on Office.',
 not_fetched:'Fetch the exact GitHub tip with Mastermind first.',
 divergent:'Review the divergent or ahead history on Office; no reset, merge commit or rebase is performed.',
 path_policy:'Review these upstream changes locally; Mastermind only updates bounded ordinary allowed files.',
 ignored_collision:'Review the local ignored file or directory; nothing was overwritten intentionally.',
 sync_apply_failed:'Inspect local Git status and the branch tip before retrying. Do not retry blindly.',
 sync_result_uncertain:'Read the exact branch tip and index on Office before retrying.',
 unsupported_git:'Check the Office Git runtime and local repository status.'
}
export class GitSyncError extends Error {
 constructor(reasonCode,message){
  super(message)
  this.details={layer:'mastermind_origin',component:'git_sync',reasonCode:'git_sync_'+reasonCode,remediation:actions[reasonCode]}
 }
}
const fail=(code,message)=>new GitSyncError(code,message)
function info(file){
 try{return fs.lstatSync(file)}catch(e){if(e.code==='ENOENT')return null;throw e}
}
function ordinary(file,kind,optional=false){
 const s=info(file)
 if(!s&&optional)return
 if(!s||fs.realpathSync(file)!==file||s.uid!==process.getuid()||
    (kind==='directory'?!s.isDirectory():!s.isFile()||s.nlink!==1))
  throw fail('checkout_unsupported','Git control files or directories are not ordinary owned paths.')
}
function refuseSymbolicRef(file){
 const st=info(file)
 if(!st)return
 ordinary(file,'file')
 if(st.size>1024||fs.readFileSync(file,'utf8').startsWith('ref:'))
  throw fail('checkout_unsupported','Synchronization requires direct local branch and private refs.')
}
function local(root,args,{buffer=false,allow=[],timeout=12000,maxBuffer=2*1024*1024,input,withFile=false}={}){
 try{return execFileSync(gitPath,[...guard,...(withFile?['-c','protocol.file.allow=always']:[]),...args],
  {cwd:root,env:noCredentialEnv,encoding:buffer?'buffer':'utf8',timeout,maxBuffer,
   input,stdio:[input===undefined?'ignore':'pipe','pipe','pipe'],killSignal:'SIGKILL'})}
 catch(e){if(allow.includes(e.status))return null;throw fail('unsupported_git','A bounded local Git check did not verify.')}
}
function sourceMeta(r){
 const root=projectRoot(r.root), dir=path.join(r.root,'.git')
 if(root.device!==r.identity?.device||root.inode!==r.identity?.inode)
  throw fail('checkout_unsupported','The activated repository identity changed.')
 const location=info(dir)
 if(location?.isFile()&&location.uid===process.getuid()&&location.nlink===1)
  throw fail('shared_storage','This checkout uses a Git directory pointer; linked or redirected Git storage is not supported.')
 ordinary(dir,'directory');ordinary(path.join(dir,'config'),'file')
 if(info(path.join(dir,'config')).size>64*1024)throw fail('config_unsupported','Repository configuration exceeds the sync inspection budget.')
 const entries=local(r.root,['config','--local','--no-includes','--null','--list']).split('\0').filter(Boolean)
 const config=new Map()
 for(const entry of entries){
  const i=entry.indexOf('\n'), k=entry.slice(0,i), v=entry.slice(i+1)
  if(i<1||!allowedConfig.test(k)||/\r|\n/.test(v))
   throw fail('config_unsupported','Nonstandard repository Git configuration is outside synchronization scope.')
  const prior=config.get(k)??[]
  config.set(k,[...prior,v])
 }
 for(const p of ['HEAD','index','packed-refs','ORIG_HEAD','info/exclude'])
  ordinary(path.join(dir,p),'file',!['HEAD','index'].includes(p))
 for(const p of ['refs','objects','objects/info','objects/pack','info'])
  ordinary(path.join(dir,p),'directory',p==='info')
 // Keep these as independent fail-closed checks. Inspect presence only; never
 // follow a pointer or return the contents or paths of Git metadata.
 if(gitOperationMarkers.some(p=>info(path.join(dir,p))))
  throw fail('git_busy','A Git operation marker or lock is present; synchronization did not start.')
 if(sharedStorageMarkers.some(p=>info(path.join(dir,p))))
  throw fail('shared_storage','This checkout uses shared or linked Git storage; synchronization did not start.')
 if(info(path.join(dir,'shallow')))
  throw fail('shallow_storage','This checkout has shallow Git history; synchronization did not start.')
 if(unsupportedStorageMarkers.some(p=>info(path.join(dir,p))))
  throw fail('unsupported_storage','This checkout has unsupported local Git metadata; synchronization did not start.')
 for(const p of ['refs/heads','refs/mastermind','refs/mastermind/remote'])
  ordinary(path.join(dir,p),'directory',true)
 if(local(r.root,['rev-parse','--show-toplevel']).trim()!==r.root||
    local(r.root,['rev-parse','--absolute-git-dir']).trim()!==dir)
  throw fail('checkout_unsupported','Repository Git scope does not match the activated checkout.')
 const one=k=>{const values=config.get(k);return values?.length===1?values[0]:undefined}
 const origin=url=>typeof url==='string'?url.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1]?.toLowerCase():undefined
 const fetchOrigin=origin(one('remote.origin.url'))
 const pushOrigin=config.has('remote.origin.pushurl')?origin(one('remote.origin.pushurl')):fetchOrigin
 if(!name.test(r.githubOrigin??'')||fetchOrigin!==r.githubOrigin.toLowerCase()||pushOrigin!==fetchOrigin)
  throw fail('origin_changed','Fetch and push must point to the same pinned github.com repository.')
 const ref=local(r.root,['symbolic-ref','--no-recurse','-q','HEAD'],{allow:[1]})?.trim()
 const branch=ref?.slice('refs/heads/'.length)
 const upstream=one('branch.'+branch+'.merge')
 if(!refName.test(ref??'')||one('branch.'+branch+'.remote')!=='origin'||!refName.test(upstream??'')||
    local(r.root,['check-ref-format',ref],{allow:[1]})===null||local(r.root,['check-ref-format',upstream],{allow:[1]})===null)
  throw fail('upstream_required','The checked-out branch must track one ordinary origin branch.')
 const mirror='refs/mastermind/remote/'+sha(JSON.stringify([fetchOrigin,ref,upstream])).slice(0,40)
 for(const rel of [ref,ref+'.lock','logs/HEAD','logs/'+ref,mirror,mirror+'.lock','logs/'+mirror]){
  const pieces=rel.split('/')
  for(let i=1;i<=pieces.length;i++)
   ordinary(path.join(dir,...pieces.slice(0,i)),i===pieces.length?'file':'directory',true)
  if(rel.endsWith('.lock')&&info(path.join(dir,rel)))
   throw fail('git_busy','An exact branch or synchronization ref is locked.')
 }
 for(const rel of [ref,mirror,'ORIG_HEAD'])refuseSymbolicRef(path.join(dir,rel))
 const head=local(r.root,['rev-parse','--verify','HEAD^{commit}']).trim()
 if(!oid.test(head))throw fail('checkout_unsupported','Repository does not use a supported full commit SHA.')
 return {r,dir,...root,ref,upstream,head,repo:fetchOrigin,mirror}
}
function requireClean(meta){
 const {r}=meta
 if(local(r.root,['ls-files','--stage','-z']).split('\0').some(row=>row.startsWith('160000 ')))
  throw fail('checkout_unsupported','Synchronization does not inspect or update repositories with submodules.')
 const flags=local(r.root,['ls-files','-v','-z']).split('\0')
 if(flags.some(x=>/^[a-zS] /.test(x))||
    local(r.root,['status','--porcelain=v1','-z','--untracked-files=normal','--ignore-submodules=none']))
  throw fail('dirty_checkout','Local checkout has staged, unstaged, untracked, or masked files.')
}
function maybeRef(root,ref){
 const out=local(root,['show-ref','--verify','--hash',ref],{allow:[128,1]})
 if(out===null)return null
 const hash=out.trim()
 if(!oid.test(hash))throw fail('unsupported_git','Unexpected local reference format.')
 return hash
}
function ancestry(root,head,tip){
 if(head===tip)return 'current'
 if(local(root,['merge-base','--is-ancestor',head,tip],{allow:[1]})!==null)return 'behind'
 if(local(root,['merge-base','--is-ancestor',tip,head],{allow:[1]})!==null)return 'ahead'
 return 'diverged'
}
function packWithinBudget(root){
 const dir=path.join(root,'objects','pack')
 let total=0
 const entries=fs.readdirSync(dir)
 if(entries.length>20)return false
 for(const entry of entries){
  const s=fs.lstatSync(path.join(dir,entry))
  if(!s.isFile()||s.nlink!==1)return false
  total+=s.size
  if(total>byteLimit)return false
 }
 return true
}
function transfer(cwd,args,{network=false,quota=false,timeout=20000}={}){
 return new Promise((resolve,reject)=>{
  const env=network?{...noCredentialEnv,PATH:'/opt/homebrew/bin:/usr/bin:/bin',HOME:os.homedir(),
   GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'}:noCredentialEnv
  const p=spawn(gitPath,[...guard,...args],{cwd,env,detached:true,stdio:['ignore','pipe','pipe']})
  let stdout=[],total=0,cause
  const kill=code=>{
   cause??=code
   if(p.pid)try{process.kill(-p.pid,'SIGKILL')}catch{}
  }
  const bounded=chunk=>{total+=chunk.length;if(total>65536)kill('fetch_budget')}
  p.stdout.on('data',x=>{bounded(x);if(total<=65536)stdout.push(x)})
  p.stderr.on('data',bounded)
  const deadline=setTimeout(()=>kill('fetch_budget'),timeout)
  const size=quota?setInterval(()=>{try{if(!packWithinBudget(cwd))kill('fetch_budget')}catch{kill('fetch_budget')}},100):null
  p.once('error',()=>kill(network?'remote_unavailable':'unsupported_git'))
  p.once('close',code=>{
   clearTimeout(deadline);clearInterval(size)
   if(quota)try{if(!packWithinBudget(cwd))cause??='fetch_budget'}catch{cause??='fetch_budget'}
   if(code!==0||cause){
    const reason=cause??(network?'remote_unavailable':'unsupported_git')
    reject(fail(reason,reason==='fetch_budget'?'Git transfer exceeded its bounded time, output or pack budget.':'Git transfer did not verify.'))
   }else resolve(Buffer.concat(stdout).toString('utf8'))
  })
 })
}
const remoteGuard=['-c','credential.helper=','-c','credential.helper=!/opt/homebrew/bin/gh auth git-credential',
 '-c','protocol.https.allow=always','-c','http.followRedirects=false','-c','http.sslVerify=true',
 '-c','fetch.fsckObjects=true','-c','transfer.unpackLimit=1','-c','fetch.unpackLimit=1']
async function githubProbe(temp,repo,ref){
 const url='https://github.com/'+repo+'.git'
 const result=(await transfer(temp,[...remoteGuard,'ls-remote','--heads','--refs',url,ref],{network:true})).trim()
 const rows=result.split('\n'), [sha,returned,...extra]=rows[0].split('\t')
 if(rows.length!==1||!oid.test(sha)||returned!==ref||extra.length)
  throw fail('remote_unavailable','GitHub did not return the exact pinned branch.')
 return sha
}
async function githubImport(temp,repo,ref){
 const url='https://github.com/'+repo+'.git'
 await transfer(temp,[...remoteGuard,'fetch',...localFiles,'--',url,ref+':refs/mastermind/incoming'],{network:true,quota:true})
 return maybeRef(temp,'refs/mastermind/incoming')
}
const sameBinding=(a,b)=>a.root===b.root&&a.device===b.device&&a.inode===b.inode&&
 a.ref===b.ref&&a.upstream===b.upstream&&a.repo===b.repo&&a.head===b.head
function assertIncomingFiles(m,tip,canWrite){
 const rows=local(m.root,['diff-tree','--no-commit-id','--no-renames','--no-ext-diff','--no-textconv',
  '--raw','-z','-r',m.head,tip]).split('\0').filter(Boolean)
 if(rows.length%2||rows.length>128)
  throw fail('path_policy','The update exceeds the 64-file synchronization budget.')
 for(let i=0;i<rows.length;i+=2){
  const raw=rows[i].match(/^:(000000|100644) (000000|100644) ([a-f0-9]{40}) ([a-f0-9]{40}) [AMD]$/)
  const file=rows[i+1]
  if(!raw||!ordinaryPath.test(file)||file.split('/').some(x=>!x||x==='.'||x==='..'||/^\.git$/i.test(x))||
     !canWrite(m.r,file,true))
   throw fail('path_policy','The exact update contains a protected path, non-ordinary path, link, or submodule.')
  const segments=file.split('/')
  for(let j=1;j<segments.length;j++){
   const dir=path.join(m.root,...segments.slice(0,j))
   const found=info(dir)
   if(found&&(!found.isDirectory()||fs.realpathSync(dir)!==dir))
    throw fail('ignored_collision','An upstream file would traverse a local link, case conflict, or non-directory.')
  }
  for(const a of [['--cached'],['--source='+tip]]){
   const attrs=local(m.root,['check-attr',...a,'-z','filter','working-tree-encoding','--',file]).split('\0')
   if(attrs.length!==7||attrs[0]!==file||attrs[3]!==file||attrs[1]!=='filter'||attrs[4]!=='working-tree-encoding'||
      [attrs[2],attrs[5]].some(x=>x!=='unspecified'&&x!=='unset'))
    throw fail('path_policy','An affected file uses a configured Git filter or working-tree encoding.')
  }
  const onDisk=info(path.join(m.root,file))
  if(raw[1]==='000000'&&onDisk)throw fail('ignored_collision','A new upstream path would replace a local file or directory.')
  if(onDisk&&(!onDisk.isFile()||onDisk.nlink!==1))
   throw fail('path_policy','An affected on-disk file is not ordinary and unlinked.')
  if(raw[2]!=='000000'){
   const size=Number(local(m.root,['cat-file','-s',raw[4]]))
   if(!Number.isSafeInteger(size)||size>256*1024)
    throw fail('path_policy','An incoming file exceeds the 256 KiB synchronization limit.')
   // Same commit validator and no raw finding/payload leave the origin via sync.
   try{assertOrdinaryGitText(local(m.root,['cat-file','blob',raw[4]],{buffer:true}),file,'GitHub')}
   catch{throw fail('path_policy','An incoming file fails ordinary text or credential policy.')}
  }
 }
 return rows.length/2
}

export function buildGitSyncTools({find,canWrite,canSynchronize=()=>false,beforeApply=()=>{},
 remoteProbe=githubProbe,remoteImport=githubImport}){
 const busy=new Set()
 const using=async(a,run)=>{
  if(!a||Object.keys(a).length!==3||Object.keys(a).some(k=>!['sourceId','expectedHead','expectedRemoteHead'].includes(k))||
     typeof a.sourceId!=='string'||typeof a.expectedHead!=='string'||!oid.test(a.expectedHead)||
     typeof a.expectedRemoteHead!=='string'||!oid.test(a.expectedRemoteHead))
   throw fail('invalid_request','Provide exact source ID, local HEAD and GitHub branch SHA.')
  const get=()=>{
   let r
   try{r=find(a.sourceId)}catch{throw fail('source_policy','The source is not active or no longer identity-bound.')}
   if(!r||r.kind!=='repo'||r.readmeOnly||r.identity?.topLevelOnly||r.candidate||!canSynchronize(r))
    throw fail('source_policy','Synchronization is restricted to ordinary active owner repositories.')
   try{return sourceMeta(r)}catch(e){
    if(e instanceof GitSyncError)throw e
    throw fail('checkout_unsupported','The exact local checkout could not be verified.')
   }
  }
  const first=get(), lockKey=first.device+':'+first.inode
  if(busy.has(lockKey))throw fail('git_busy','An exact-source synchronization is already in progress.')
  if(first.head!==a.expectedHead)throw fail('local_head_changed','The exact checked-out HEAD differs from the request.')
  const current=()=>{
   const now=get()
   if(!sameBinding(first,now))throw fail('local_head_changed','Checkout identity, branch, upstream, or HEAD changed.')
   requireClean(now)
   return now
  }
  busy.add(lockKey)
  let temp
  try{
   current()
   temp=fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()),'mastermind-git-sync-'))
   local(temp,['init','--bare','--quiet','--template='])
   return await run(first,current,temp)
  }finally{
   busy.delete(lockKey)
   if(temp)fs.rmSync(temp,{recursive:true,force:true})
  }
 }
 const verifyRemote=async(temp,m,expected)=>{
  if(await remoteProbe(temp,m.repo,m.upstream)!==expected)
   throw fail('remote_head_changed','The remote branch does not match the reviewed GitHub SHA.')
 }
 return {
  fetch:a=>using(a,async(m,current,temp)=>{
   await verifyRemote(temp,m,a.expectedRemoteHead)
   // Seed only the exact known local HEAD. Foreign GitHub data enters the private
   // bare repo first, with no inherited checkout configuration.
   await transfer(temp,['-c','protocol.file.allow=always','-c','transfer.unpackLimit=1','-c','fetch.unpackLimit=1',
    'fetch',...localFiles,'--',m.root,m.head+':refs/mastermind/local-head'],{quota:true})
   if(await remoteImport(temp,m.repo,m.upstream)!==a.expectedRemoteHead||
      maybeRef(temp,'refs/mastermind/incoming')!==a.expectedRemoteHead)
    throw fail('remote_head_changed','The fetched tip does not match the reviewed GitHub SHA.')
   const relationship=ancestry(temp,m.head,a.expectedRemoteHead)
   current()
   if(local(temp,['cat-file','-t',a.expectedRemoteHead]).trim()!=='commit')
    throw fail('remote_unavailable','The fetched remote branch did not contain a commit.')
   const old=maybeRef(m.root,m.mirror)
   // This is local object import only. Do not allow fetched data to change the
   // checked-out branch, user remote-tracking refs, index, or worktree.
   current()
   local(m.root,['-c','fetch.fsckObjects=true','fetch',...localFiles,'--','file://'+temp,a.expectedRemoteHead],{withFile:true})
   current()
   if(local(m.root,['cat-file','-t',a.expectedRemoteHead]).trim()!=='commit')
    throw fail('sync_result_uncertain','The exact object import did not verify.')
   local(m.root,['update-ref','--no-deref','-m','Mastermind verified fetch',m.mirror,a.expectedRemoteHead,old??'0'.repeat(40)])
   if(maybeRef(m.root,m.mirror)!==a.expectedRemoteHead)
    throw fail('sync_result_uncertain','The private local fetch ref did not verify.')
   current()
   return {sourceId:a.sourceId,status:'fetched',head:m.head,remoteHead:a.expectedRemoteHead,
    branch:m.ref.slice(11),upstream:m.upstream.slice(11),relationship,inspectionRef:m.mirror,verified:true,checkoutChanged:false}
  }),
  fastForward:a=>using(a,async(m,current,temp)=>{
   if(maybeRef(m.root,m.mirror)!==a.expectedRemoteHead)
    throw fail('not_fetched','The verified private fetch tip differs from the requested commit.')
   const relationship=ancestry(m.root,m.head,a.expectedRemoteHead)
   if(!['behind','current'].includes(relationship))
    throw fail('divergent','The local branch is ahead of or has diverged from GitHub. Nothing was overwritten.')
   await verifyRemote(temp,m,a.expectedRemoteHead)
   current()
   beforeApply(m.r)
   const changeCount=assertIncomingFiles(m,a.expectedRemoteHead,canWrite)
   current()
   if(maybeRef(m.root,m.mirror)!==a.expectedRemoteHead)
    throw fail('not_fetched','The private fetch ref changed before apply.')
   if(relationship==='behind'){
    // Git owns its normal worktree/index guards. Explicitly refuse overwriting
    // ignored files, autostashing, hooks, and recursive submodule updates.
    try{local(m.root,['merge','--ff-only','--no-overwrite-ignore','--no-autostash','--no-edit','--',a.expectedRemoteHead])}
    catch{throw fail('sync_apply_failed','Git did not complete the guarded fast-forward.')}
    try{
     const now=sourceMeta(m.r)
     if(!sameBinding({...m,head:a.expectedRemoteHead},now)||now.head!==a.expectedRemoteHead||
        local(m.root,['rev-parse','--verify','ORIG_HEAD']).trim()!==m.head)
      throw Error('Checkout or ORIG_HEAD changed.')
     requireClean(now)
    }catch{throw fail('sync_result_uncertain','The worktree may have changed, but exact fast-forward readback did not verify.')}
   }
   return {sourceId:a.sourceId,status:relationship==='current'?'already_current':'fast_forwarded',
    branch:m.ref.slice(11),upstream:m.upstream.slice(11),previousHead:m.head,head:a.expectedRemoteHead,
    changedFileCount:changeCount,verified:true,pushed:false,deployed:false}
  })
 }
}
