import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {spawnSync} from 'node:child_process'
import {randomUUID} from 'node:crypto'
import {git,projectPath,sha,cleanText} from '../mastermind-mcp/trust.mjs'

// Preserve the existing blocking patterns. Scan signatures independently so a
// reference or fixture can never mask a provider-token or private-key finding.
const privateKey=/-----BEGIN .*PRIVATE KEY-----/g
const providerToken=/\b(?:sk-|ghp_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{10,}/gi
const assignedValue=/(?:api.?key|password|token|secret)\s*[:=]\s*(['"]?)([A-Za-z0-9_./+-]{20,})/gi
const sourceFile=/\.(?:[cm]?[jt]sx?)$/i
const fixturePath=/(?:^|\/)(?:__tests__|tests|test|__fixtures__|fixtures)\/|\.(?:test|spec)\.[cm]?[jt]sx?$/i
const fixtureMarkers=new Set(['synthetic-fixture-not-a-secret','test-placeholder-not-a-credential'])
const plainEnvReference=/^process\.env\.[A-Z_][A-Z0-9_]*$/
const nextSyntax=/^[ \t]*(?:[,;}]?[ \t]*(?:\r?\n|\r|$))/
const controls=/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u
export function credentialFinding(text,p){
 const findings=[]
 for(const [category,pattern] of [['private_key_marker',privateKey],['provider_token_format',providerToken]]){
  const hit=text.matchAll(pattern).next().value
  if(hit)findings.push({category,index:hit.index,value:hit[0]})
 }
 for(const hit of text.matchAll(assignedValue)){
  const [whole,quote,value]=hit
  const rest=text.slice(hit.index+whole.length)
  if(typeof p==='string'&&sourceFile.test(p)){
   // Only the entire unquoted direct reference or an exactly quoted, fixed
   // no-value marker in test source qualifies. Do not waive generic test strings.
   if(!quote&&plainEnvReference.test(value)&&nextSyntax.test(rest))continue
   if(quote&&fixturePath.test(p)&&fixtureMarkers.has(value)&&rest[0]===quote&&nextSyntax.test(rest.slice(1)))continue
  }
  findings.push({category:'credential_literal_assignment',index:hit.index+whole.length-value.length,value})
  break
 }
 if(!findings.length)return null
 const first=findings.sort((a,b)=>a.index-b.index)[0]
 const pathSensitive=typeof p==='string'&&(controls.test(p)||credentialFinding(p)||findings.some(x=>p.includes(x.value)))
 return {category:first.category,line:text.slice(0,first.index).split(/\r\n|\r|\n|\u2028|\u2029/u).length,
  ...(typeof p==='string'?(pathSensitive?{pathRedacted:true}:{path:p}):{})}
}
const credentialReview='Inspect the indicated line locally on Office. Do not paste the value into chat. Remove hardcoded credentials and rotate or revoke real credentials according to your security procedure. Use a direct environment-variable reference or a fixed, visibly non-secret test placeholder instead. Retry only after correcting the source. If a finding is in HEAD, review cleanup locally with the owner; Mastermind does not provide a scan override.'
const oid=/^[a-f0-9]{40}$/
const absent=file=>{try{fs.lstatSync(file);return false}catch(e){if(e.code==='ENOENT')return true;throw e}}
const sorted=items=>JSON.stringify([...items].sort())
const maxFileBytes=256*1024
export class CommitScopeError extends Error {
 constructor(reasonCode,message,fields={}){
  super(message)
  this.details={reasonCode,...fields}
 }
}
function checkSize(p,size,side){
 if(size>maxFileBytes)throw new CommitScopeError('commit_file_too_large',
  'Selected file exceeds the 256 KiB per-file commit limit ('+side+'). Commit a smaller change only if both file versions fit.',
  {path:p,side,actualBytes:size,maxBytes:maxFileBytes})
}
function ordinary(bytes,p,side){
 checkSize(p,bytes.length,side)
 let text
 try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes)}catch{}
 if(text===undefined||bytes.includes(0))throw new CommitScopeError('commit_non_text','Selected content must be UTF-8 text.',{path:p,side})
 const finding=credentialFinding(text,p)
 if(finding){
  const fileLabel=finding.pathRedacted?'[redacted filename]':finding.path
  throw new CommitScopeError('commit_possible_credential',
   'Selected content may contain a credential; no commit performed. '+fileLabel+':'+finding.line+
   ' ('+side+'; '+finding.category+'). Inspect that line locally on Office; do not share the value. No override is available.',
   {...finding,side,ownerReview:credentialReview})
 }
}
function bytesAtGit(root,oid,p){
 checkSize(p,Number(git(root,['cat-file','-s',oid])),'HEAD')
 return git(root,['cat-file','blob',oid],{encoding:'buffer'})
}
function readLocal(file,p){
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
 try{
  const s=fs.fstatSync(fd)
  if(!s.isFile()||s.nlink!==1)throw Error('Expected a bounded ordinary project file.')
  checkSize(p,s.size,'working tree')
  // Bounded even if the file grows between fstat and read.
  const buffer=Buffer.alloc(maxFileBytes+1)
  let n=0
  while(n<buffer.length){
   const count=fs.readSync(fd,buffer,n,buffer.length-n,n)
   if(!count)break
   n+=count
  }
  const bytes=buffer.subarray(0,n)
  ordinary(bytes,p,'working tree')
  return {bytes,mode:s.mode&0o100?'100755':'100644'}
 }finally{fs.closeSync(fd)}
}
export function structuralPlan(r,base,paths){
 return paths.map(p=>{
  const file=projectPath(r.root,p,true)
  const entry=git(r.root,['--literal-pathspecs','ls-tree','-z',base,'--',p])
  const match=entry.match(/^(100644|100755) blob ([a-f0-9]{40})\t([^\0]+)\0$/)
  if(entry&&(!match||match[3]!==p))throw Error('Only exact ordinary Git files can be committed.')
  const previous=match?.[2]??null
  if(previous)ordinary(bytesAtGit(r.root,previous,p),p,'HEAD')
  if(absent(file)){
   if(!previous)throw Error('The selected path is neither present nor a tracked deletion.')
   return {path:p,previous,kind:'deleted'}
  }
  if(!previous){
   try{
    git(r.root,['check-ignore','--no-index','-q','--','./'+p])
    throw Error('Git ignores the selected new path.')
   }catch(e){if(e.status!==1)throw e}
  }
  const attr=git(r.root,['check-attr','-z','filter','working-tree-encoding','--',p]).split('\0')
  if([attr[2],attr[5]].some(x=>!['unspecified','unset'].includes(x)))throw new CommitScopeError('commit_unsupported_filter','Selected path uses a Git content filter or encoding; no commit was made.',{path:p})
  const {bytes,mode}=readLocal(file,p)
  if(bytes.includes(Buffer.from('\r\n')))throw new CommitScopeError('commit_unsupported_line_endings','This scoped commit does not normalize CRLF files; no commit was made.',{path:p})
  const blob=git(r.root,['hash-object','--no-filters','--stdin'],{input:bytes,stdio:['pipe','pipe','pipe']}).trim()
  if(!oid.test(blob))throw Error('The selected file hash did not verify.')
  return {path:p,previous,previousMode:match?.[1]??null,blob,mode,digest:sha(bytes),kind:!previous?'added':blob!==previous||mode!==match[1]?'modified':'unchanged'}
 })
}
export function exactProtectedCommitReview(r,items){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mastermind-review-'))
 try{
  return items.filter(x=>x.kind!=='unchanged').map(item=>{
   if(item.kind!=='modified'||item.mode!==item.previousMode)
    throw new CommitScopeError('commit_protected_change_type','Protected files support content changes only, not creation, deletion or mode changes.',{path:item.path})
   const before=path.join(dir,'before'),after=path.join(dir,'after')
   const current=readLocal(projectPath(r.root,item.path),item.path)
   if(sha(current.bytes)!==item.digest||current.mode!==item.mode)throw Error('Selected files changed before review.')
   fs.writeFileSync(before,bytesAtGit(r.root,item.previous,item.path),{mode:0o600})
   fs.writeFileSync(after,current.bytes,{mode:0o600})
   const diff=spawnSync('/usr/bin/diff',['-U','0','-L','HEAD','-L','proposed',before,after],
    {encoding:'utf8',env:{PATH:'/usr/bin:/bin',LC_ALL:'C'},timeout:5000,maxBuffer:16384})
   if(diff.error?.code==='ENOBUFS')throw new CommitScopeError('commit_protected_review_too_large','The exact protected diff is too large for Office review.',{path:item.path,maxCharacters:2200})
   if(diff.status!==1||!diff.stdout.startsWith('--- HEAD\n+++ proposed\n@@'))throw Error('The exact protected diff could not be verified.')
   return item.path+'\n'+diff.stdout
  }).join('\n')
 }finally{fs.rmSync(dir,{recursive:true,force:true})}
}
function namedChanges(root,commit){
 const columns=git(root,['diff-tree','--no-commit-id','--name-status','-r','-z','-M',commit]).split('\0')
 const rows=[]
 for(let i=0;i<columns.length&&columns[i];){
  const k=columns[i++],p=columns[i++]
  if(/^R\d+$/.test(k))rows.push({kind:'renamed',from:p,path:columns[i++]})
  else rows.push({kind:({A:'added',D:'deleted',M:'modified'})[k]??'changed',path:p})
 }
 return rows
}
export function checkedCommitSubject(message){
 const msg=cleanText(message,220)
 if(msg.includes('\n')||credentialFinding(msg))throw Error('Use a short commit subject without credentials.')
 return msg
}
export function commitStructural({r,base,ref,paths,message,plan,validate}){
 const root=r.root,dir=path.join(root,'.git'),refname='refs/heads/'+ref
 if(!fs.lstatSync(dir).isDirectory()||fs.realpathSync(dir)!==dir||git(root,['rev-parse','--absolute-git-dir']).trim()!==dir)throw Error('Structural commits need a regular local Git checkout.')
 const msg=checkedCommitSubject(message)
 const index=path.join(dir,'index'),lock=index+'.lock',alt=path.join(dir,'mastermind-index-'+randomUUID())
 const fd=fs.openSync(lock,'wx',0o600)
 let refMoved=false,indexMoved=false
 try{
  const check=()=>{
   validate()
   if(git(root,['symbolic-ref','HEAD']).trim()!==refname||git(root,['rev-parse','HEAD']).trim()!==base)throw Error('The branch changed before commit.')
   if(['MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','sequencer'].some(x=>!absent(path.join(dir,x))))throw Error('Finish the in-progress Git operation before committing.')
   try{git(root,['diff','--cached','--quiet','--no-ext-diff','--no-textconv','HEAD','--'])}catch(e){
    if(e.status===1)throw new CommitScopeError('commit_index_not_clean','The staging area already has changes. Nothing was staged or committed.')
    throw new CommitScopeError('commit_index_unavailable','Could not verify the Git staging area. Nothing was staged or committed.')
   }
   if(JSON.stringify(structuralPlan(r,base,paths))!==JSON.stringify(plan))throw Error('Selected files changed before commit.')
  }
  check()
  const original=fs.lstatSync(index)
  if(!original.isFile()||original.nlink!==1||fs.realpathSync(index)!==index)throw Error('Unexpected Git index.')
  fs.copyFileSync(index,alt,fs.constants.COPYFILE_EXCL)
  const env={PATH:'/usr/bin:/bin',HOME:os.homedir(),GIT_CONFIG_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_INDEX_FILE:alt}
  const indexGit=(args,opts={})=>git(root,args,{env,...opts})
  const selected=plan.filter(x=>x.kind!=='unchanged')
  for(const item of selected){
   if(item.kind==='deleted')indexGit(['update-index','--force-remove','--',item.path])
   else{
    const {bytes,mode}=readLocal(projectPath(root,item.path),item.path)
    if(sha(bytes)!==item.digest||mode!==item.mode)throw Error('File changed during staging.')
    const blob=indexGit(['hash-object','-w','--no-filters','--stdin'],{input:bytes,stdio:['pipe','pipe','pipe']}).trim()
    if(blob!==item.blob)throw Error('Git blob did not verify.')
    indexGit(['update-index','--add','--cacheinfo',mode,blob,item.path])
   }
  }
  const tree=indexGit(['write-tree']).trim()
  const changed=git(root,['diff-tree','--no-commit-id','--no-renames','--name-only','-z','-r',base,tree]).split('\0').filter(Boolean)
  if(!changed.length||sorted(changed)!==sorted(selected.map(x=>x.path)))throw Error('Prepared commit did not match the exact selected files.')
  const commit=git(root,['commit-tree',tree,'-p',base,'-m',msg]).trim()
  if(!oid.test(commit))throw Error('Cannot verify prepared commit.')
  check()
  fs.writeFileSync(fd,fs.readFileSync(alt));fs.fsyncSync(fd)
  // The held index lock blocks normal checkout/staging; the ref update compares the original branch tip.
  git(root,['update-ref','--no-deref','-m','Mastermind scoped commit',refname,commit,base])
  refMoved=true
  fs.renameSync(lock,index);indexMoved=true
  if(git(root,['rev-parse','HEAD']).trim()!==commit)throw Error('Commit landed but HEAD changed; inspect it before retrying.')
  return {commitSha:commit,paths:changed,changes:namedChanges(root,commit),verified:true}
 }catch(e){
  if(refMoved&&!indexMoved)throw Error('Commit landed but Git index publication did not complete. Inspect the repository; do not retry.')
  throw e
 }finally{
  fs.closeSync(fd)
  if(!refMoved&&!absent(lock))fs.unlinkSync(lock)
  if(!absent(alt))fs.unlinkSync(alt)
 }
}

export {ordinary as assertOrdinaryGitText}
