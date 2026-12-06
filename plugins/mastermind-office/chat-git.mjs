import {gitInventory} from './chat-inventory.mjs'
import path from 'node:path'
import {cleanText,git,readState,save,state} from '../mastermind-mcp/trust.mjs'
import {checkedCommitSubject,commitStructural,CommitScopeError,exactProtectedCommitReview,structuralPlan} from './chat-structural-git.mjs'
import {githubTarget} from '../mastermind-mcp/github.mjs'

const sha40=/^[a-f0-9]{40}$/
export function configuredGithub(r){
 const origin=git(r.root,['remote','get-url','--push','origin']).trim()
 const hit=origin.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/)
 if(!hit)throw Error('This source does not have an exact github.com origin.')
 return hit[1].toLowerCase()
}
export function discoverGithub(r){
 if(r.kind!=='repo'||r.readmeOnly)return null
 try{return configuredGithub(r)}catch{return null}
}
function branch(r){const b=git(r.root,['branch','--show-current']).trim();if(!b)throw Error('The checkout has detached HEAD.');return b}
function head(r){return git(r.root,['rev-parse','HEAD']).trim()}
function commitParent(r,sha){return git(r.root,['rev-parse',sha+'^']).trim()}

export function buildGitTools({find,canWrite,canReviewProtected=()=>false,router,approval,automatic,ownerChat=false,target=githubTarget,receiptFile=path.join(state,'chat-commits.json')}){
 const protectedPath=(r,p)=>ownerChat&&canReviewProtected(r,p)
 const eligible=(r,p)=>canWrite(r,p)||protectedPath(r,p)
 const gitRepo=id=>{
  const r=find(id)
  if(r.kind!=='repo'||r.readmeOnly||r.identity.topLevelOnly||git(r.root,['rev-parse','--show-toplevel']).trim()!==r.root)throw Error('Use an activated Git repository.')
  return r
 }
 const receipts=()=>readState(receiptFile,{})
 const remember=(sha,record)=>{
  const prior=Object.entries(receipts()).slice(-199)
  save(receiptFile,Object.fromEntries([...prior,[sha,record]]))
 }
 async function status(sourceId){
  const r=gitRepo(sourceId)
  let origin=null
  try{origin=configuredGithub(r)}catch{}
  const inventory=gitInventory(r,eligible)
  const {truncated:inventoryTruncated,...details}=inventory
  const changed=details.workingTree.files.map(f=>f.path)
  return {sourceId,branch:git(r.root,['branch','--show-current']).trim()||null,head:head(r),origin,changed:changed.slice(0,40),
   truncated:changed.length>40||inventoryTruncated.files,macApproval:!automatic(r),...details,inventoryTruncated}
 }
 async function commit({sourceId,paths,message}){
  const r=gitRepo(sourceId)
  if(Array.isArray(paths)&&paths.length>12)throw new CommitScopeError('commit_path_limit','Select at most 12 exact paths in one commit.',{maxPaths:12,actualPaths:paths.length})
  if(!Array.isArray(paths)||!paths.length||new Set(paths).size!==paths.length||paths.some(p=>!eligible(r,p)))
   throw new CommitScopeError('commit_scope_denied','Commit only explicitly requested ordinary files in this repo.')
  const base=head(r),ref=branch(r)
  let repo=null
  try{repo=configuredGithub(r)}catch{}
  let result
  // The owner ChatGPT route uses the exact-path index transaction for tracked files as well as additions/deletions.
  // Leave the separate legacy approval/sandbox route unchanged.
  if(ownerChat){
   const plan=structuralPlan(r,base,paths)
   if(plan.every(x=>x.kind==='unchanged'))throw new CommitScopeError('commit_no_selected_changes','None of the selected files differs from HEAD.')
   const run=()=>({sourceId,...commitStructural({r,base,ref,paths,message,plan,validate:()=>{
    const now=gitRepo(sourceId)
    if(now.root!==r.root||now.identity.inode!==r.identity.inode||now.identity.device!==r.identity.device||
      paths.some(p=>!eligible(now,p)))throw Error('Repository scope changed; inspect it first.')
   }})})
   const controlled=plan.filter(x=>protectedPath(r,x.path)&&x.kind!=='unchanged')
   if(controlled.length){
    const subject=checkedCommitSubject(message)
    const review='Commit selected files?\n\nRepository: '+r.root+'\nBranch: '+ref+'\nSubject: '+subject+'\n\n'+
     plan.filter(x=>x.kind!=='unchanged').map(x=>x.kind+' '+x.path).join('\n')+'\n\nExact protected changes:\n'+exactProtectedCommitReview(r,controlled)
    if(review.length>2200)throw new CommitScopeError('commit_protected_review_too_large',
     'The exact protected diff does not fit in one Office review. Try one protected file per commit; no diff was truncated.',{maxCharacters:2200,actualCharacters:review.length})
    result=await approval(cleanText(review,2200),run)
   }else result=automatic(r)?run():await approval('Commit these exact paths?\n'+plan.map(x=>x.kind+' '+x.path).join('\n'),run)
  }else{
   const diff=git(r.root,['--literal-pathspecs','diff','--no-ext-diff','--no-textconv','HEAD','--',...paths])
   if(/-----BEGIN .*PRIVATE KEY-----|\b(?:sk-|ghp_|github_pat_|xox[baprs]-|AKIA)[A-Za-z0-9_-]{10,}|(?:api.?key|password|token|secret)\s*[:=]\s*['"]?[A-Za-z0-9_./+-]{20,}/i.test(diff))throw Error('The selected diff may contain a credential; no commit performed.')
   if(head(r)!==base||branch(r)!==ref||find(sourceId).root!==r.root||
      git(r.root,['--literal-pathspecs','diff','--no-ext-diff','--no-textconv','HEAD','--',...paths])!==diff)throw Error('Repository state changed; inspect it first.')
   result=await router('commitWorkbenchChanges',{sourceId,paths,message})
  }
  if(result.verified!==true||branch(r)!==ref||head(r)!==result.commitSha||commitParent(r,result.commitSha)!==base)throw Error('Commit did not verify; check local status before retrying.')
  remember(result.commitSha,{sourceId,root:r.root,device:r.identity.device,inode:r.identity.inode,repo,ref,base,sha:result.commitSha,status:'committed'})
  return {...result,branch:ref,origin:repo}
 }
 async function push({sourceId,commitSha,branch:ref}){
  const r=gitRepo(sourceId)
  if(typeof commitSha!=='string'||!sha40.test(commitSha)||typeof ref!=='string')throw Error('Supply the exact commit and branch returned by Mastermind.')
  const prior=receipts()
  const destination=configuredGithub(r)
  if(ownerChat&&r.githubOrigin!==destination)throw Error('GitHub origin changed since activation, or no origin was approved. Reactivate the source before pushing.')
  const matches=(record,sha)=>record?.sha===sha&&record.sourceId===sourceId&&record.root===r.root&&
   record.device===r.identity.device&&record.inode===r.identity.inode&&record.ref===ref&&record.repo===destination
  const get=sha=>Object.hasOwn(prior,sha)?prior[sha]:null
  const record=get(commitSha)
  if(!matches(record,commitSha)||head(r)!==commitSha||branch(r)!==ref||commitParent(r,commitSha)!==record.base)
   throw Error('Push only the current HEAD of a Mastermind-created commit chain to its original configured GitHub branch.')
  const unverified=()=>new CommitScopeError('push_unverified_chain','The remote is not the base of a continuous, verified chain of Mastermind-created commits on this branch. No push was made.')
  const uncertain=()=>new CommitScopeError('push_uncertain_delivery','A previous push did not return a verified result. Check GitHub before retrying.')
  if(record.status==='sending')throw uncertain()
  const plan=target(r.root,ref,commitSha)
  try{
   if(plan.repo.toLowerCase()!==destination||plan.branch!==ref||plan.sha!==commitSha||!sha40.test(plan.prev))throw unverified()
   const chain=[]
   for(let cursor=commitSha;cursor!==plan.prev;){
    if(chain.length===100)throw new CommitScopeError('push_chain_limit','A push can verify at most 100 unpublished commits. No push was made.',{maxCommits:100})
    const link=get(cursor)
    if(!matches(link,cursor)||!sha40.test(link.base))throw unverified()
    if(link.status==='sending')throw uncertain()
    if(!['committed','pushed'].includes(link.status))throw unverified()
    const exact=git(r.root,['--no-replace-objects','rev-list','--parents','-n','1',cursor]).trim().split(' ')
    if(exact.length!==2||exact[0]!==cursor||exact[1]!==link.base)throw unverified()
    chain.push(cursor)
    cursor=link.base
   }
   const deliver=()=>{
    if(find(sourceId).root!==r.root||branch(r)!==ref||configuredGithub(r)!==destination||head(r)!==commitSha)throw Error('The project or destination changed before push.')
    remember(commitSha,{...record,status:'sending'})
    const result=plan.send()
    if(result.verified!==true||result.commitSha!==commitSha)throw Error('GitHub push result did not verify.')
    remember(commitSha,{...record,status:'pushed'})
    return {...result,sourceId,pushedCommitCount:chain.length}
   }
   if(ownerChat&&automatic(r))return deliver()
   return await approval('Push the exact Mastermind commit to GitHub?\n\n'+destination+' / '+ref+'\n'+commitSha+
      '\nVerified unpublished commits: '+chain.length+'\nThis can trigger existing GitHub workflows.',deliver)
  }finally{plan.dispose()}
 }
 return {status,commit,push}
}
