import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {setTimeout as delay} from 'node:timers/promises'
import {git,state,readState,save} from '../mastermind-mcp/trust.mjs'

export const version='4.0.0'
export const guidance=[
 'Mastermind projects have a repo, branch, objective, acceptance checklist, and current evidence. A goal checkpoint persists this state between messages. A checkpoint does not run in the background.',
 'The project-check list can recover a missing receipt ID from the current source and HEAD; only associate a receipt with the goal when its task and history match. A queued check is not a result. A repaired prerequisite is not goal completion.',
 'In the goal workflow, a failed check yields the remaining diagnostic groups. For exact-match patches, an ambiguous_match result includes positions and numbered recovery windows. Inspect the intended window, then use an exact version-bound start line and column when needed. A rejected match did not modify the file. Same-file replacements can be verified and published together. Keep independent checklist items moving. The normal workflow is inspect, narrow, edit, verify, then continue to the next open item.',
 'For longer local work, resumeWorkbenchGoal combines recent check receipts, an exact checkpoint if supplied, optional file reads and diagnostics. Group independent version-bound patches where appropriate; a completed edit result already contains readback. A running check can continue on Office after the current turn; uncued coding cannot. ChatGPT manages its tool budget and does not expose a remaining count to Mastermind. Save the first checkpoint early and update it at milestones, not after every edit.',
 'Checkpoint text supports multiline plans, scope and evidence within the advertised limits. Store summaries and exact receipts rather than raw output.',
 'Candidate runtime tools select an installed Node/npm pair for related install, generation, and validation; changing it requires reinstalling dependent artifacts. App sessions are local and time-bounded, and their receipts never represent deployment.',
 'Candidate install receipts carry archive verification and observed runtime versions. Prisma generation is a separate offline candidate job. Candidate integration produces a local review branch and a receipt; nothing is pushed or deployed.',
 'Goal summaries distinguish verified steps, open steps, a real blocker, and the next step. Progress is completed checkpoints divided by documented checkpoints. If the ChatGPT turn ends before verification, preserve the current receipt and checkpoint for the next turn.'
].join(' ')

export function progressHint(job){
 if(job.status==='queued'||job.status==='running')return {phase:'awaiting_result',terminal:false}
 if(job.status==='completed'&&job.verified)return {phase:'check_passed',terminal:true}
 if(job.status==='failed'){
  const output=(job.stdout??'')+'\n'+(job.stderr??'')
  if(/(?:^|\n)(?:[^\n]*?\b)?tsc: (?:command )?not found\b/.test(output))
   return {phase:'missing_executable',executable:'tsc',offline:true,terminal:true}
  return {phase:'check_failed',terminal:true}
 }
 return {phase:'receipt_requires_review',terminal:true}
}

export async function awaitBuild(read,{ms=4200,poll=250}={}){
 let job=read()
 const until=Date.now()+ms
 while(['queued','running'].includes(job.status)&&Date.now()<until){
  await delay(Math.min(poll,Math.max(1,until-Date.now())))
  job=read()
 }
 const checkState=progressHint(job)
 const buildDiagnostic=job.status==='failed'?{layer:'office_worker',component:'local_execution',code:checkState.phase,
  remediation:checkState.phase==='missing_executable'?'Verify the selected Node/npm runtime and the exact installed dependencies.':
   'Review the bounded job output and confirm the exact package script. Correct the failure before retrying.'
 }:job.status==='interrupted'?{layer:'office_worker',component:'local_execution',code:'worker_interrupted',
  remediation:'Inspect existing output and current source state. The interrupted job is not replayed.'
 }:undefined
 return {...job,checkState,...(buildDiagnostic?{buildDiagnostic}:{})}
}

const idPattern=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const stages=new Set(['todo','active','done','blocked'])
const goalStatuses=new Set(['active','blocked','completed','stopped'])
export const checkpointTextLimits=Object.freeze({
 objective:1200,acceptance:2000,limits:1600,blocker:1500,next:1600,verification:2200,label:220,evidence:1200
})
export const checkpointTextBudget=16*1024
export class CheckpointInputError extends Error{
 constructor(field,code,details={}){
  const suffix=details.limit===undefined?'':` (${details.actual} ${details.unit}; limit ${details.limit})`
  super(`Checkpoint not saved: ${field}: ${code}${suffix}.`)
  this.name='CheckpointInputError'
  this.issue={field,code,...details}
 }
}
function checkpointText(value,key,field=key){
 const limit=checkpointTextLimits[key]
 if(typeof value!=='string')throw new CheckpointInputError(field,'invalid_text_type')
 if(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value))
  throw new CheckpointInputError(field,'unsupported_control')
 const text=value.replace(/\r\n?/g,'\n').trim()
 if(!text)throw new CheckpointInputError(field,'empty_text')
 // JSON Schema maxLength counts Unicode code points in the submitted text.
 const actual=[...value].length
 if(actual>limit)throw new CheckpointInputError(field,'text_too_long',{limit,actual,unit:'characters'})
 return text
}
export function projectContext(r){
 const context={name:r.name,kind:r.kind}
 if(r.kind==='repo'){
  context.branch=git(r.root,['rev-parse','--abbrev-ref','HEAD']).trim()
  context.head=git(r.root,['rev-parse','HEAD']).trim()
  if(!r.readmeOnly){
   try{
    const manifest=path.join(r.root,'package.json'),st=fs.lstatSync(manifest)
    if(st.isFile()&&st.size<=65536){
     const pkg=JSON.parse(fs.readFileSync(manifest,'utf8'))
     const deps=Object.assign({},pkg.dependencies,pkg.devDependencies)
     const selected=['next','react','vue','nuxt','svelte','typescript','vite','vitest','jest','@prisma/client','express'].filter(k=>Object.hasOwn(deps,k)&&typeof deps[k]==='string'&&/^[~^<>=*xv0-9 .|+-]{1,60}$/i.test(deps[k]))
     context.stack=Object.fromEntries(selected.map(k=>[k,deps[k]]))
     context.packageManager=pkg.packageManager?.match(/^(npm|pnpm|yarn|bun)(?:@[0-9.]+)?$/)?.[0]??(fs.existsSync(path.join(r.root,'pnpm-lock.yaml'))?'pnpm':fs.existsSync(path.join(r.root,'yarn.lock'))?'yarn':fs.existsSync(path.join(r.root,'bun.lock'))?'bun':fs.existsSync(path.join(r.root,'package-lock.json'))?'npm':null)
     const node=pkg.engines?.node
     if(typeof node==='string'&&/^[~^<>=*xv0-9 .|+-]{1,60}$/i.test(node))context.node=node
    }
   }catch{/* No package metadata is also valid. */}
  }
 }
 return context
}

export function goalTools(find,readBuild,{dir=state}={}){
 const file=id=>{if(typeof id!=='string'||!idPattern.test(id))throw Error('Use the exact checkpoint ID for this conversation.');return path.join(dir,'chat-goal-'+id+'.json')}
 function load(r,id){
  const saved=readState(file(id),null)
  if(!saved||saved.sourceId!==r.id||saved.device!==r.identity.device||saved.inode!==r.identity.inode)throw Error('No checkpoint for this exact source and goal ID.')
  return saved
 }
 function view(r,record,context=projectContext(r)){
  const {device,inode,...data}=record
  const completed=data.steps.filter(s=>s.status==='done').length
  const total=data.steps.length
  const branchChanged=data.branch!==context.branch
  const receipts=data.receipts.map(old=>{
   try{const j=readBuild({sourceId:data.sourceId,runId:old.runId});return {...old,status:j.status,verified:j.verified===true}}
   catch{return {...old,status:'unavailable',verified:false}}
  })
  const openSteps=data.steps.filter(s=>s.status!=='done').map(s=>s.label)
  const pendingCheckIds=receipts.filter(j=>['queued','running'].includes(j.status)).map(j=>j.runId)
  const failedCheckIds=receipts.filter(j=>j.status==='failed').map(j=>j.runId)
  return {...data,receipts,project:context,progress:{completed,total,percent:Math.round(100*completed/total)},branchChanged,
   openSteps,pendingCheckIds,failedCheckIds,
   phase:branchChanged?'branch_changed':['stopped','completed'].includes(data.status)?'closed':
    pendingCheckIds.length?'verification_pending':failedCheckIds.length?'verification_failed':data.status==='blocked'?'blocked':'work_open'}

 }
 function get({sourceId,goalId}){const r=find(sourceId);return view(r,load(r,goalId))}
 function write(a){
  const r=find(a.sourceId), context=projectContext(r)
  if(r.kind!=='repo'||r.readmeOnly)throw Error('Goal checkpoints are available for full activated repositories.')
  const prior=a.goalId===undefined?null:load(r,a.goalId)
  if(prior){
   if(prior.revision!==a.revision)throw Error('Goal changed. Read the latest checkpoint before updating.')
   if(prior.branch!==context.branch)throw Error('Branch changed. Reconcile scope before making a new checkpoint.')
   if(['completed','stopped'].includes(prior.status))throw Error('This goal is closed. Create a new checkpoint only for a new owner direction.')
  }else if(a.revision!==undefined)throw Error('Do not supply a revision for a new goal.')
  if(!goalStatuses.has(a.status)||!Array.isArray(a.steps)||a.steps.length<1||a.steps.length>12)throw Error('Provide a goal status and one to twelve plan steps.')
  const labels=new Set()
  const steps=a.steps.map((s,i)=>{
   if(!s||typeof s!=='object'||Array.isArray(s)||Object.keys(s).some(k=>!['label','status','evidence'].includes(k))||!stages.has(s.status))throw Error('Use exact plan step fields.')
   const label=checkpointText(s.label,'label',`steps[${i}].label`)
   if(labels.has(label))throw Error('Use distinct plan step labels.')
   labels.add(label)
   const evidence=s.evidence===undefined?null:checkpointText(s.evidence,'evidence',`steps[${i}].evidence`)
   if(s.status==='done'&&!evidence)throw Error('A done step needs a concise observed result.')
   return {label,status:s.status,evidence}
  })
  const optional=k=>a[k]===undefined?null:checkpointText(a[k],k)
  const objective=checkpointText(a.objective,'objective'),acceptance=checkpointText(a.acceptance,'acceptance'),limits=checkpointText(a.limits,'limits')
  const blocker=optional('blocker'),next=optional('next'),verification=optional('verification')
  const totalBytes=[objective,acceptance,limits,blocker,next,verification,...steps.flatMap(s=>[s.label,s.evidence])]
   .reduce((n,value)=>n+(value===null?0:Buffer.byteLength(value,'utf8')),0)
  if(totalBytes>checkpointTextBudget)throw new CheckpointInputError('checkpoint','aggregate_text_too_large',{limit:checkpointTextBudget,actual:totalBytes,unit:'utf8_bytes'})
  const checks=a.checks??prior?.receipts.map(r=>r.runId)??[]
  if(!Array.isArray(checks)||checks.length>6||new Set(checks).size!==checks.length||checks.some(id=>typeof id!=='string'||!idPattern.test(id)))throw Error('Provide up to six exact, distinct build receipt IDs.')
  const receipts=checks.map(runId=>{const job=readBuild({sourceId:a.sourceId,runId});return {runId,task:job.task,status:job.status,verified:job.verified===true}})
  if(a.status==='blocked'&&(!blocker||!next))throw Error('Name the actual blocker and the next action.')
  if(a.status==='active'&&!next)throw Error('An active goal needs its next action.')
  if(a.status==='completed'&&(blocker||next||!verification||steps.some(s=>s.status!=='done')||receipts.some(j=>j.status!=='completed'||!j.verified)))throw Error('Completion requires all steps done, no blocker or next action, an observed acceptance result, and any submitted check receipts to be verified.')
  const goalId=prior?.goalId??randomUUID(),now=new Date().toISOString()
  const record={goalId,sourceId:r.id,device:r.identity.device,inode:r.identity.inode,branch:context.branch,revision:(prior?.revision??0)+1,
   objective,acceptance,limits,status:a.status,steps,blocker,next,verification,receipts,createdAt:prior?.createdAt??now,updatedAt:now}
  save(file(goalId),record)
  return view(r,record,context)
 }
 return {get,write}
}
