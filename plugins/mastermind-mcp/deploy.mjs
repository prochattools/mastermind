// Production dispatch for an already configured GitHub Actions production
// workflow. It never creates a project, environment, tag or workflow.
import assert from 'node:assert/strict'
import path from 'node:path'
import os from 'node:os'
import {execFileSync} from 'node:child_process'
import {git,sha} from './trust.mjs'
export function githubRepo(root){
 const u=git(root,['remote','get-url','--push','origin']).trim()
 const m=u.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/)
 if(!m)throw Error('No exact supported GitHub origin is bound to the project.')
 return m[1]
}
const hash=/^[a-f0-9]{40}$/
const enc=encodeURIComponent
export function localGh(endpoint,{method='GET',body}={}){
 if(!/^repos\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\//.test(endpoint))throw Error('Unexpected GitHub API target.')
 try{
  const out=execFileSync('/opt/homebrew/bin/gh',['api','--hostname','github.com','-X',method,'-H','X-GitHub-Api-Version: 2026-03-10',endpoint,
   ...(body?['--input','-']:[])],{env:{PATH:'/opt/homebrew/bin:/usr/bin:/bin',HOME:os.homedir(),GH_HOST:'github.com',GH_PROMPT_DISABLED:'1'},
   input:body?JSON.stringify(body):undefined,encoding:'utf8',timeout:20000,maxBuffer:1024*1024,stdio:[body?'pipe':'ignore','pipe','pipe']}).trim()
  return out?JSON.parse(out):{}
 }catch{throw Error('GitHub did not confirm the operation. Inspect the exact workflow or run before retrying.')}
}
export function productionIntent(repo,workflow,tag,commit,api=localGh){
 assert(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(repo))
 assert(typeof workflow==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,110}\.ya?ml$/.test(workflow),'Name the exact production workflow filename.')
 assert(typeof tag==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,110}$/.test(tag)&&!tag.includes('..'),'Specify an existing immutable release tag.')
 assert(hash.test(commit),'Specify the exact release commit.')
 const base='repos/'+repo
 function snapshot(){
  const rel=api(base+'/releases/tags/'+enc(tag))
  assert(rel.immutable===true&&rel.tag_name===tag&&rel.draft===false&&!rel.prerelease,'An existing immutable, non-prerelease release is required.')
  let obj=api(base+'/git/ref/tags/'+enc(tag)).object
  if(obj?.type==='tag'&&hash.test(obj.sha))obj=api(base+'/git/tags/'+obj.sha).object
  assert(obj?.type==='commit'&&obj.sha===commit,'Release tag does not bind the exact commit.')
  const w=api(base+'/actions/workflows/'+enc(workflow))
  assert(Number.isSafeInteger(w.id)&&w.state==='active'&&w.path==='.github/workflows/'+workflow,'The specified workflow is not active.')
  const doc=api(base+'/contents/.github/workflows/'+enc(workflow)+'?ref='+enc(commit))
  assert(doc.encoding==='base64'&&typeof doc.content==='string'&&doc.content.length<150000,'Workflow bytes are not verifiable.')
  const spec=Buffer.from(doc.content,'base64').toString('utf8')
  // This is a conservative configuration check, not proof of what a script
  // does. The reviewed workflow and its required provider approvals still run.
  assert(/(?:^|[^A-Za-z_])workflow_dispatch\s*[:\]\n]/m.test(spec)&&/^\s+environment:\s*(?:"production"|'production'|production)\s*$/mi.test(spec),'The workflow must expose manual dispatch and a production environment.')
  const environment=api(base+'/environments/production')
  assert(environment?.name==='production'&&Number.isSafeInteger(environment.id),'Production environment was not verified.')
  return {workflowId:w.id,contentHash:sha(spec),releaseId:rel.id,environmentId:environment.id}
 }
 const prereq=snapshot()
 const review='Repository: '+repo+'\nWorkflow: '+workflow+'\nEnvironment: production\nImmutable release: '+tag+'\nCommit: '+commit+'\nWorkflow content SHA-256: '+prereq.contentHash
 return {review,dispatch(){
  assert.deepEqual(snapshot(),prereq,'Release or deployment configuration changed after approval.')
  const receipt=api(base+'/actions/workflows/'+enc(workflow)+'/dispatches',{method:'POST',body:{ref:tag}})
  if(!Number.isSafeInteger(receipt.workflow_run_id))throw Error('Dispatch outcome is uncertain. Do not retry automatically.')
  const run=api(base+'/actions/runs/'+receipt.workflow_run_id)
  assert.equal(run.id,receipt.workflow_run_id)
  assert.equal(run.head_sha,commit,'The workflow run is not bound to the reviewed commit. Check the provider immediately.')
  assert.equal(run.workflow_id,prereq.workflowId)
  assert.equal(run.event,'workflow_dispatch')
  return {repo,workflow,tag,commitSha:commit,runId:run.id,workflowId:prereq.workflowId,runUrl:'https://github.com/'+repo+'/actions/runs/'+run.id,workflowStatus:run.status??'queued',verifiedDispatch:true,verifiedProduction:false}
 }}
}
export function productionStatus(record,api=localGh){
 assert(Number.isSafeInteger(record.runId)&&Number.isSafeInteger(record.workflowId)&&hash.test(record.commitSha))
 const base='repos/'+record.repo
 const r=api(base+'/actions/runs/'+record.runId)
 assert(r.id===record.runId&&r.workflow_id===record.workflowId&&r.head_sha===record.commitSha)
 // No uncorrelated deployment record is sufficient, even on the same SHA.
 // Production success is not claimed in the absence of a provider receipt.
 return {...record,workflowStatus:r.status,conclusion:r.conclusion??null,verifiedProduction:false}
}
