import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {state,source,save,readState,git} from './trust.mjs'
import {approvalMode, routineBuild} from './build-approval.mjs'
const id=process.argv[2]
if(!/^[a-f0-9-]{36}$/.test(id??''))process.exit(2)
const file=path.join(state,id+'.json')
const lock=path.join(state,id+'.started')
try{fs.closeSync(fs.openSync(lock,'wx',0o600))}catch{process.exit(3)}
const job=readState(file,null)
if(!job||job.status!=='approved'||Date.now()-Date.parse(job.approvedAt)>30000)process.exit(4)
const append=(status,extra={})=>save(file,{...job,status,...extra,updatedAt:new Date().toISOString()})
const cancel=new AbortController()
const timer=setInterval(()=>{
 if(fs.existsSync(path.join(state,id+'.cancel')))cancel.abort()
},250)
try{
 const selected=source(job.sourceId)
 if(selected!==job.root||git(selected,['rev-parse','HEAD']).trim()!==job.head)throw Error('Project changed after approval.')
 if(fs.existsSync(path.join(state,id+'.cancel'))){cancel.abort();throw Error('Run was cancelled before starting.')}
 if(job.grantId!=null){
  if(job.grantId!==approvalMode(job.sourceId,selected).grantId||!(job.kind==='surface'||(job.kind==='shell'&&routineBuild(job.command))))throw Error('Auto-build permission is no longer valid for this job.')
 }
 append('running',{pid:process.pid})
 if(job.kind==='surface'){
  const {launchStaticSurface}=await import('./surface.mjs')
  const surface=await launchStaticSurface(selected,job.packageDir)
  append('running',{pid:process.pid,outcome:{url:surface.url,verified:true}})
  const duration=setTimeout(()=>cancel.abort(),4*60*60*1000)
  await new Promise(resolve=>cancel.signal.aborted?resolve():cancel.signal.addEventListener('abort',resolve,{once:true}))
  clearTimeout(duration)
  surface.stop()
  append('cancelled',{outcome:{url:surface.url,closed:true}})
 }else{
 const {default:{runSafeCommand}}=await import('../runners/command-runner.cjs')
 const r=await runSafeCommand({sourceId:job.sourceId,sourceRoot:selected,commandKind:'run_repo_shell',commandText:job.command,
  packageDir:job.packageDir,timeoutMs:job.timeoutMs,networkAccess:false,ownerShellWorktrees:[],signal:cancel.signal})
 const status=cancel.signal.aborted?'cancelled':r.status==='completed'&&r.exitCode===0&&r.details?.repositorySandbox===true?'completed':'failed'
 append(status,{outcome:{exitCode:r.exitCode,reason:r.reason,changedPaths:r.changedPaths??[],stdout:r.stdout?.slice(-6000),stderr:r.stderr?.slice(-3000),sandbox:r.details?.repositorySandbox}})
 }
}catch(e){append(cancel.signal.aborted?'cancelled':'failed',{error:e instanceof Error?e.message:'Work failed.'})}
finally{clearInterval(timer)}
