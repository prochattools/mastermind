import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {projectRoot,readState,save,state} from '../mastermind-mcp/trust.mjs'

const uuid=/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const namePattern=/^install-[A-Za-z0-9]{6}$/
const receiptName=/^stage-([a-f0-9-]{36})\.json$/
const match=(a,b)=>a.device===b.device&&a.inode===b.inode
const inspect=p=>{
 const st=fs.lstatSync(p)
 if(!st.isDirectory()||st.uid!==process.getuid()||(st.mode&0o077)!==0||fs.realpathSync(p)!==p)
  throw Error('A private installer directory is unavailable or changed.')
 return {device:st.dev,inode:st.ino}
}
function child(parent,name){
 const root=path.join(parent,name)
 try{fs.mkdirSync(root,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
 inspect(root)
 return root
}
function layout(base){
 inspect(base)
 const directory=child(base,'chat-npm-stage-v1')
 return {directory,staging:child(directory,'work'),records:child(directory,'records'),quarantine:child(directory,'quarantine')}
}
function receipt(l,id){
 if(typeof id!=='string'||!uuid.test(id))throw Error('Use an exact installer staging receipt ID.')
 return path.join(l.records,'stage-'+id+'.json')
}
function load(l,id){
 const record=readState(receipt(l,id),null)
 if(!record||record.schema!==1||record.id!==id||!namePattern.test(record.name)||!Number.isSafeInteger(record.stage?.device)||
   !Number.isSafeInteger(record.stage?.inode)||typeof record.source?.root!=='string')
  throw Error('No verified installer provenance for that ID. Do not infer it from a folder name.')
 return record
}
function exact(l,record){
 if(!match(projectRoot(record.source.root),record.source))throw Error('Candidate identity changed; no staging action taken.')
 const p=path.join(l.staging,record.name)
 if(!match(inspect(p),record.stage))throw Error('Installer stage identity changed; no staging action taken.')
 return p
}

export function createNpmStage(source,base=state){
 const l=layout(base)
 if(!match(projectRoot(source.root),source))throw Error('Candidate identity changed before staging.')
 if(inspect(l.staging).device!==source.device)
  throw Error('Candidate and private installer staging must be on the same filesystem.')
 const id=randomUUID(),stage=fs.mkdtempSync(path.join(l.staging,'install-'))
 const payload={schema:1,id,name:path.basename(stage),source,stage:inspect(stage),phase:'opened'}
 // Never begin npm work until provenance is recorded in private state outside the candidate.
 save(receipt(l,id),payload)
 return {id,stage}
}

export async function finishNpmStage(id,{recovery=false,base=state,remove=fs.promises.rm}={}){
 const l=layout(base),record=load(l,id)
 if(record.phase!=='opened')throw Error('Installer staging is not open.')
 const stage=exact(l,record)
 if(recovery){
  save(receipt(l,id),{...record,phase:'requires_recovery'})
  return 'requires_recovery'
 }
 try{
  // Installer cleanup only. Candidate data is never traversed by this operation.
  if(exact(l,record)!==stage)throw Error('Installer stage changed.')
  await remove(stage,{recursive:true,force:false,maxRetries:4,retryDelay:120})
 }catch{
  // Publish quarantine eligibility only after the worker's own cleanup is no longer active.
  exact(l,record)
  save(receipt(l,id),{...record,phase:'quarantinable'})
  return 'quarantinable'
 }
 // A receipt that outlives a successful removal cannot resolve to another inode.
 try{fs.unlinkSync(receipt(l,id))}catch{}
 return 'removed'
}

export function stageReview(id,base=state){
 const l=layout(base),record=load(l,id)
 if(record.phase==='quarantined'){
  if(!match(inspect(path.join(l.quarantine,id,'stage')),record.stage))throw Error('Quarantine identity changed.')
  return {id,phase:'quarantined',changed:false}
 }
 if(record.phase==='quarantinable')exact(l,record)
 return {id,phase:record.phase,changed:false}
}
export function quarantineNpmStage(id,base=state){
 const l=layout(base),record=load(l,id)
 if(record.phase!=='quarantinable'){
  if(record.phase==='quarantined')return stageReview(id,base)
  throw Error('Only settled installer staging can be quarantined. Open or rollback-required staging needs local review.')
 }
 const from=exact(l,record)
 const bucket=path.join(l.quarantine,id)
 // Exclusively reserve an empty destination. An interruption is not retried blindly.
 fs.mkdirSync(bucket,{mode:0o700})
 const to=path.join(bucket,'stage')
 exact(l,record)
 fs.renameSync(from,to)
 if(!match(inspect(to),record.stage))throw Error('Moved installer stage requires local review; no data was deleted.')
 save(receipt(l,id),{...record,phase:'quarantined'})
 return {id,phase:'quarantined',changed:true}
}

function unsettled(base=state){
 const l=layout(base),out=[]
 const dir=fs.opendirSync(l.records)
 try{
  for(let n=0;n<2000&&out.length<50;n++){
   const entry=dir.readSync()
   if(!entry)break
   const id=entry.name.match(receiptName)?.[1]
   if(!id)continue
   try{out.push(stageReview(id,base))}catch{/* No access to an unverified stage. */}
  }
 }finally{dir.closeSync()}
 return {staging:out,limit:50}
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const [operation,id,...extra]=process.argv.slice(2)
 try{
  if(extra.length||!(operation==='list'&&id===undefined||['review','quarantine'].includes(operation)&&id))
   throw Error('Use list, review <receipt-id>, or quarantine <reviewed-receipt-id>.')
  console.log(JSON.stringify(operation==='list'?unsettled():operation==='review'?stageReview(id):quarantineNpmStage(id)))
 }catch(e){console.error(e.code?'The exact private staging operation did not complete; review locally before retrying.':e.message);process.exitCode=1}
}
