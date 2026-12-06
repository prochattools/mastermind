import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {state,source,projectRoot,readState,save} from './trust.mjs'
function file(id){
 if(typeof id!=='string'||!/^repo-[a-f0-9]{20}$/.test(id))throw Error('Invalid project ID.')
 return path.join(state,'approval-'+id+'.json')
}
export function approvalMode(id,root,{includeGrant=true}={}){
 try{
  if(source(id)!==root)return {mode:'ask'}
  const now=projectRoot(root)
  const r=readState(file(id),null)
  // A previous time-limited confirmation does not authorize a persistent grant.
  if(r?.mode==='auto_build'&&r.persistent===true&&r.root===root&&r.device===now.device&&r.inode===now.inode&&
     typeof r.grantId==='string'&&/^[0-9a-f-]{36}$/.test(r.grantId)&&Number.isSafeInteger(r.issuedAt)&&r.issuedAt>0){
   return {mode:'auto_build',...(includeGrant?{grantId:r.grantId}:{})}
  }
 }catch{/* Invalid or unavailable state cannot confer permission. */}
 return {mode:'ask'}
}
export function approvalRevision(id){
 return readState(file(id),null)?.grantId??null
}
export function storeApprovalMode(id,identity,mode){
 if(source(id)!==identity.root)throw Error('Project registration changed.')
 if(mode==='ask'){save(file(id),{mode,grantId:randomUUID()});return {mode}}
 if(mode!=='auto_build')throw Error('Invalid approval mode.')
 const issuedAt=Date.now()
 save(file(id),{...identity,mode,persistent:true,issuedAt,grantId:randomUUID()})
 return {mode}
}
// No arbitrary shell text, chaining, options, or environment overrides in Auto-build.
export function routineBuild(command){
 return typeof command==='string'&&/^(?:npm|pnpm|yarn) run (?:build|test|lint|typecheck)$/.test(command)&&!command.includes('\n')
}
