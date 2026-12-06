import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {state,readState,save,sha} from '../mastermind-mcp/trust.mjs'
import {configuredGithub} from './chat-git.mjs'
import {productionIntent,productionStatus,localGh} from '../mastermind-mcp/deploy.mjs'

const enc=encodeURIComponent
const gitSha=/^[a-f0-9]{40}$/
const file=(id)=>{
 if(typeof id!=='string'||!/^[a-f0-9-]{36}$/.test(id))throw Error('Use an exact deployment ID.')
 return path.join(state,'chat-deploy-'+id+'.json')
}
export function deploymentTools(find,{api=localGh}={}){
 function source(sourceId){
  const r=find(sourceId)
  if(r.kind!=='repo'||r.readmeOnly||!r.githubOrigin||configuredGithub(r)!==r.githubOrigin)throw Error('Production requires the activated repo’s unchanged GitHub origin.')
  return r
 }
 function plan({sourceId,workflow,tag,commitSha}){
  const r=source(sourceId)
  const {review}=productionIntent(r.githubOrigin,workflow,tag,commitSha,api)
  return {sourceId,repo:r.githubOrigin,environment:'production',workflow,tag,commitSha,review,dispatched:false}
 }
 function dispatch({sourceId,workflow,tag,commitSha}){
  const r=source(sourceId),repo=r.githubOrigin
  const p=productionIntent(repo,workflow,tag,commitSha,api)
  const id=randomUUID()
  const key=sha(JSON.stringify([repo,workflow,tag,commitSha]))
  const lock=path.join(state,'chat-deploy-'+key+'.lock')
  let fd
  try{fd=fs.openSync(lock,'wx',0o600)}catch(e){if(e.code==='EEXIST')throw Error('That exact deployment already has a receipt. Inspect it instead of dispatching again.');throw e}
  try{fs.writeFileSync(fd,id+'\n');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
  const base={deploymentId:id,sourceId,repo,workflow,tag,commitSha,environment:'production',verifiedProduction:false}
  save(file(id),{...base,state:'dispatching'})
  try{
   if(source(sourceId).githubOrigin!==repo)throw Error('Destination changed.')
   const result={...base,...p.dispatch(),state:'dispatched'}
   save(file(id),result)
   return result
  }catch{return {...base,state:'dispatch_uncertain',requiresReconciliation:true}}
 }
 function evidence(r){
  if(r.workflowStatus!=='completed'||r.conclusion!=='success')return r
  try{
   const base='repos/'+r.repo
   const rows=api(base+'/deployments?environment=production&sha='+enc(r.commitSha)+'&per_page=10')
   for(const d of Array.isArray(rows)?rows:[]){
    if(d.sha!==r.commitSha||d.environment!=='production'||!Number.isSafeInteger(d.id))continue
    const list=api(base+'/deployments/'+d.id+'/statuses?per_page=1')
    const s=Array.isArray(list)?list[0]:null
    if(!s||s.state!=='success'||s.environment!=='production'||!new RegExp('^'+r.runUrl.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'(?:/job/\\d+)?/?$').test(s.log_url??''))continue
    return {...r,providerDeployment:{id:d.id,state:'success'},verifiedProduction:false,note:'GitHub reports a production deployment for this run. Live app health still needs independent verification.'}
   }
  }catch{/* No matching, readable provider receipt is not a successful deployment. */}
  return {...r,note:'Workflow success alone does not verify a production rollout.'}
 }
 function status({sourceId,deploymentId}){
  const r=source(sourceId)
  const j=readState(file(deploymentId),null)
  if(!j||j.sourceId!==sourceId||j.repo!==r.githubOrigin)throw Error('No deployment receipt in this source.')
  if(j.state==='dispatching')return {...j,state:'dispatch_uncertain',requiresReconciliation:true}
  return evidence(productionStatus(j,api))
 }
 function trackPush({sourceId,workflow,commitSha}){
  const r=source(sourceId)
  if(typeof workflow!=='string'||!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,110}\.ya?ml$/.test(workflow)||typeof commitSha!=='string'||!gitSha.test(commitSha))throw Error('Use an exact workflow filename and pushed commit SHA.')
  const base='repos/'+r.githubOrigin
  const response=api(base+'/actions/workflows/'+enc(workflow)+'/runs?event=push&head_sha='+commitSha+'&per_page=10')
  const rows=(response.workflow_runs??[]).filter(x=>x.event==='push'&&x.head_sha===commitSha&&Number.isSafeInteger(x.id))
  if(rows.length!==1)return {sourceId,repo:r.githubOrigin,commitSha,workflow,matchingRunIds:rows.map(x=>x.id),verifiedProduction:false,note:'No unique matching push-triggered workflow run.'}
  const x=rows[0]
  return evidence({sourceId,repo:r.githubOrigin,workflow,commitSha,runId:x.id,workflowStatus:x.status,conclusion:x.conclusion??null,runUrl:'https://github.com/'+r.githubOrigin+'/actions/runs/'+x.id,verifiedProduction:false})
 }
 return {plan,dispatch,status,trackPush}
}
