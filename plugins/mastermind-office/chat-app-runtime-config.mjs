// Fixed public settings only. No caller-supplied environment names or values,
// inherited environment, config files, or secret references are accepted.
export const PROCHAT_PUBLIC_SITE_PROFILE='public-site'
import {validMaintenanceVariable} from '../../operator-config.mjs'

export function candidateRuntimeProfileEnv(profile,maintenanceVariable){
 if(profile===undefined)return {}
 if(profile===PROCHAT_PUBLIC_SITE_PROFILE&&validMaintenanceVariable(maintenanceVariable))return {[maintenanceVariable]:'0'}
 throw Error('Unknown isolated candidate runtime profile.')
}

export function admitsProChatPublicSite(candidate,{find,isPinned,discoverOrigin,preview}){
 try{
  const lineage=new Set([candidate.id])
  let child=candidate
  for(let i=0;i<4;i++){
   const id=child.candidate?.parentId
   if(typeof id!=='string'||lineage.has(id))return false
   lineage.add(id)
   const parent=find(id)
   if(parent?.id!==id||parent.kind!=='repo'||parent.readmeOnly||parent.identity?.topLevelOnly)return false
   if(preview&&parent.root===preview.root){
    return !parent.candidate&&parent.githubOrigin===preview.githubOrigin&&discoverOrigin(parent)===preview.githubOrigin
   }
   if(isPinned(id)||!parent.candidate)return false
   child=parent
  }
 }catch{/* Stale or missing ancestor, unverifiable origin, or prohibited source. */}
 return false
}
