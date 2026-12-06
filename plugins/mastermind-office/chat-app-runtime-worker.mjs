import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import {fileURLToPath} from 'node:url'
import {execFileSync,spawn} from 'node:child_process'
import {performance} from 'node:perf_hooks'
import {candidateHttpEvidence,isEvidenceRoute} from './chat-app-http-evidence.mjs'
import {candidateRuntimeProfileEnv} from './chat-app-runtime-config.mjs'

const helper=fileURLToPath(new URL('./chat-app-runtime-listener.cjs',import.meta.url))
const MAX_TTL_MS=90_000
const PRESTART_MS=10_000
const LOG_CAP=4*1024*1024
let app,probe,publicServer,privateRoot,socket,listener,lease,startWatch,outputWatch
let finished=false,started=false,stdoutBytes=0,stderrBytes=0
const connections=new Set()
let evidenceController
const send=data=>{if(process.connected)try{process.send(data,()=>{})}catch{}}
const live=child=>child&&child.exitCode===null&&child.signalCode===null
const stopChild=child=>{if(live(child))try{child.kill('SIGKILL')}catch{}}
function finish(status,reasonCode,exitCode){
 if(finished)return
 finished=true;clearTimeout(lease);clearTimeout(startWatch);clearInterval(outputWatch);evidenceController?.abort()
 stopChild(probe);stopChild(app)
 for(const x of connections)x.destroy()
 connections.clear()
 try{publicServer?.close()}catch{}
 send({type:'final',status,reasonCode,exitCode,stdoutBytes,stderrBytes})
 const cleanup=()=>{
  if(privateRoot)try{fs.rmSync(privateRoot,{recursive:true,force:true})}catch{}
  try{if(process.connected)process.disconnect()}catch{}
  setImmediate(()=>process.exit(0))
 }
 const running=[app,probe].filter(live)
 if(running.length){
  let pending=running.length
  for(const x of running)x.once('close',()=>{if(--pending===0)cleanup()})
  // These are exact spawned children, never looked up from a PID or receipt.
  setTimeout(cleanup,1000).unref()
 }else cleanup()
}
function canUseRuntime(ref){
 try{
  const s=fs.statSync(ref.runtime)
  return fs.realpathSync(ref.runtime)===ref.runtime&&s.isFile()&&s.dev===ref.dev&&s.ino===ref.ino&&s.size===ref.size&&s.mtimeMs===ref.mtime
 }catch{return false}
}
const quote=value=>JSON.stringify(value)
const literal=value=>'(literal '+quote(value)+')'
const subpath=value=>'(subpath '+quote(value)+')'
const sys=value=>value.startsWith('/System/Library/')||value.startsWith('/usr/lib/')
function requireSystemLinkedNode(node){
 const listing=execFileSync('/usr/bin/otool',['-L',node],{encoding:'utf8',env:{HOME:'/var/empty',PATH:'/usr/bin:/bin'},maxBuffer:512*1024,timeout:1800})
  .split('\n').slice(1).map(row=>/^\s+(\S+) \(/u.exec(row)?.[1]).filter(Boolean)
 if(listing.length===0||listing.some(f=>!sys(f)))throw Error('runtime_not_system_linked')
}
function sandboxProfile({node,workspace,scratch,bridge,preflight}){
 requireSystemLinkedNode(node)
 const files=[literal('/'),literal('/dev/null'),literal('/dev/urandom'),literal(node),literal(bridge),literal(preflight),
  subpath('/usr/lib'),subpath('/System/Library'),subpath(workspace),subpath(scratch)]
 // Permit metadata traversal only on the exact ancestors of the allowed paths.
 const ancestors=new Set([])
 for(const candidate of [node,workspace,scratch,bridge,preflight,'/usr/lib','/System/Library']){
  let dir=path.dirname(candidate)
  while(dir!=='/'){ancestors.add(dir);dir=path.dirname(dir)}
 }
 return ['(version 1)','(deny default)','(allow syscall-unix)','(deny syscall-unix (syscall-number 147))',
  '(deny syscall-unix (syscall-number 82))','(allow process-exec '+literal(node)+')',
  '(allow sysctl-read)','(allow process-info* (target self))',
  '(allow file-read-metadata '+[...files,...[...ancestors].map(literal)].join(' ')+')',
  '(allow file-read-data '+files.join(' ')+')','(allow file-write* '+subpath(scratch)+')',
  '(allow network-bind network-inbound (local unix-socket '+literal(socket)+'))',
 ].join('\n')
}
function loopback(){
 return new Promise((resolve,reject)=>{
  publicServer=net.createServer(client=>{
   if(finished||!listener||connections.size>=24){client.destroy();return}
   const backend=net.createConnection({path:socket})
   for(const c of [client,backend]){
    connections.add(c);c.setTimeout(5000,()=>c.destroy());c.once('close',()=>connections.delete(c));c.on('error',()=>{client.destroy();backend.destroy()})
   }
   client.pipe(backend);backend.pipe(client)
  })
  publicServer.maxConnections=12;publicServer.on('error',reject)
  publicServer.listen({host:'127.0.0.1',port:0,exclusive:true},()=>resolve(publicServer.address().port))
 })
}
function ping(){
 return new Promise(resolve=>{
  try{if(!fs.lstatSync(socket).isSocket())return resolve(false)}catch{return resolve(false)}
  const x=net.createConnection({path:socket})
  x.setTimeout(300,()=>{x.destroy();resolve(false)})
  x.once('connect',()=>{x.destroy();resolve(true)})
  x.once('error',()=>{x.destroy();resolve(false)})
 })
}
function checkedPreflight(input){
 const {node,profile,workspace,script,env}=input
 return new Promise(resolve=>{
  const child=spawn('/usr/bin/sandbox-exec',['-p',profile,node,script],{cwd:workspace,env,stdio:['ignore','pipe','ignore']})
  probe=child;let check=''
  const timer=setTimeout(()=>{stopChild(child);resolve(false)},2800)
  child.stdout.on('data',d=>{
   check+=d.toString()
   if(check.length>32){stopChild(child);resolve(false)}
  })
  const end=(okay)=>{clearTimeout(timer);resolve(okay)}
  child.once('error',()=>end(false))
  child.once('close',code=>end(code===0&&check==='APP_BOUNDARY_OK\n'))
 })
}
async function run(m){
 if(process.platform!=='darwin'||!fs.existsSync('/usr/bin/sandbox-exec')||!canUseRuntime(m.runtime))throw Error('sandbox_or_runtime_unavailable')
 const real=fs.realpathSync(m.root)
 if(real!==m.root||path.dirname(real)!=='/private/tmp'||!/^mastermind-app-[A-Za-z0-9]+$/u.test(path.basename(real))||
    m.workspace!==path.join(real,'work')||m.scratch!==path.join(real,'job'))throw Error('untrusted_runtime_root')
 privateRoot=real
 const tmp=path.join(m.scratch,'tmp'),home=path.join(m.scratch,'home')
 for(const d of [tmp,home])fs.mkdirSync(d,{mode:0o700})
 socket=path.join(tmp,'app.sock')
 startWatch=setTimeout(()=>finish('failed','app_startup_timeout'),PRESTART_MS)
 const port=m.receiptHttpOnly===true?49152:await loopback();if(finished)return
 const marker=path.join(real,'outside-check')
 fs.writeFileSync(marker,'not allowed\n',{mode:0o600,flag:'wx'})
 const preflight=path.join(real,'boundary-check.cjs')
 const preflightCode=`
const net=require('node:net'), fs=require('node:fs'), cp=require('node:child_process');
const denials=new Set(['EPERM','EACCES']);
function blocked(start,success){return new Promise((ok,fail)=>{const s=start();s.once('error',e=>denials.has(e.code)?ok():fail(e));s.once(success,()=>{s.destroy?.();s.close?.();fail(Error('unexpected network capability'))})})}
(async()=>{
  const denied=fn=>{try{fn()}catch(e){if(denials.has(e.code))return;throw e}throw Error('unsafe filesystem capability')};
  denied(()=>fs.readFileSync(${JSON.stringify(marker)}));
  denied(()=>fs.writeFileSync(${JSON.stringify(path.join(m.workspace,'outside-write'))},'bad'));
  if(!denials.has(cp.spawnSync('/usr/bin/true',[]).error?.code)
     ||!denials.has(cp.spawnSync(process.execPath,['-e','process.exit(0)']).error?.code))throw Error('unexpected child process');
  denied(()=>fs.linkSync(${JSON.stringify(marker)},${JSON.stringify(path.join(tmp,'blocked-hardlink'))}));
  const accidentalLink=${JSON.stringify(path.join(tmp,'outside-symlink'))};
  fs.symlinkSync(${JSON.stringify(marker)}, accidentalLink);
  denied(()=>fs.readFileSync(accidentalLink));
  await blocked(()=>net.createServer().listen(0,'0.0.0.0'),'listening');
  await blocked(()=>net.createServer().listen(0,'::'),'listening');
  await blocked(()=>net.createServer().listen(0,'127.0.0.1'),'listening');
  await blocked(()=>net.connect(+process.env.PORT,'127.0.0.1'),'connect');
  await blocked(()=>net.createServer().listen(${JSON.stringify(path.join(tmp,'wrong.sock'))}),'listening');
  const bound=net.createServer(c=>c.end());
  await new Promise((ok,fail)=>{bound.on('error',fail);bound.listen(${JSON.stringify(socket)},ok)});
  await new Promise(ok=>bound.close(ok));
  console.log('APP_BOUNDARY_OK');
})().catch(()=>process.exitCode=1);
`
 fs.writeFileSync(preflight,preflightCode,{mode:0o400,flag:'wx'})
 const bridge=path.join(real,'trusted-listener.cjs')
 fs.copyFileSync(helper,bridge,fs.constants.COPYFILE_EXCL);fs.chmodSync(bridge,0o400)
 const node=m.runtime.runtime
 if(m.runtimeProfile!==undefined&&m.receiptHttpOnly!==true)throw Error('preview_profile_requires_sealed_artifact')
 const baseEnv={NODE_ENV:'production',HOST:'127.0.0.1',HOSTNAME:'127.0.0.1',PORT:String(port),HOME:home,TMPDIR:tmp,PATH:'/usr/bin:/bin'}
 const env={...candidateRuntimeProfileEnv(m.runtimeProfile,m.maintenanceVariable),...baseEnv}
 const profile=sandboxProfile({node,workspace:m.workspace,scratch:m.scratch,bridge,preflight})
 if(!await checkedPreflight({node,profile,workspace:m.workspace,script:preflight,env}))return finish('failed','app_sandbox_boundary_unverified')
 if(finished)return
 if(!canUseRuntime(m.runtime))return finish('failed','app_runtime_identity_changed')
 // Node closes/unlinks its own preflight listener; a remaining file is unsafe.
 if(fs.existsSync(socket))return finish('failed','app_unix_listener_unavailable')
 const entry=path.join(m.workspace,m.entry)
 // No inherited stdin, IPC, or extra FDs reach candidate code.
 app=spawn('/usr/bin/sandbox-exec',['-p',profile,node,'--max-old-space-size=256','--require',bridge,entry],{
  cwd:m.workspace,env,stdio:['ignore','pipe','pipe']})
 app.once('error',()=>finish('failed','app_spawn_failed'))
 app.once('exit',code=>finish(listener?'exited':'failed',listener?'app_exited':'app_exited_before_ready',code))
 app.stdout.on('data',d=>{stdoutBytes+=d.length;if(stdoutBytes+stderrBytes>LOG_CAP)finish('failed','app_output_limit')})
 app.stderr.on('data',d=>{stderrBytes+=d.length;if(stdoutBytes+stderrBytes>LOG_CAP)finish('failed','app_output_limit')})
 outputWatch=setInterval(()=>send({type:'metadata',stdoutBytes,stderrBytes}),250)
 const limit=Number.isInteger(m.ttlMs)&&m.ttlMs>=250&&m.ttlMs<=MAX_TTL_MS?m.ttlMs:MAX_TTL_MS
 const expiresAt=Date.now()+limit
 lease=setTimeout(()=>finish('expired','app_ttl_elapsed'),limit)
 const start=performance.now()
 while(!finished&&performance.now()-start<PRESTART_MS){
  if(await ping()){
   if(finished||!live(app))return
   listener=true;clearTimeout(startWatch)
   send({type:'ready',port:m.receiptHttpOnly===true?undefined:port,expiresAt});return
  }
  await new Promise(r=>setTimeout(r,80))
 }
 finish('failed','app_listener_not_verified')
}
process.on('message',message=>{
 if(message?.type==='stop')return finish('stopped','app_stopped')
 if(message?.type==='http-evidence'){
  if(finished||!listener||!live(app)||evidenceController||!isEvidenceRoute(message.route)||
     typeof message.evidenceId!=='string'||!/^[a-f0-9-]{36}$/u.test(message.evidenceId))return
  const controller=new AbortController();evidenceController=controller
  void candidateHttpEvidence(socket,message.route,controller.signal).then(result=>{
   if(!finished)send({type:'http-evidence',evidenceId:message.evidenceId,result})
  }).finally(()=>{if(evidenceController===controller)evidenceController=undefined})
  return
 }
 if(message?.type!=='start'||started)return
 started=true
 void run(message).catch(()=>finish('failed','app_runtime_preflight_failed'))
})
process.once('disconnect',()=>finish('interrupted','app_broker_disconnected'))
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,()=>finish('interrupted','app_supervisor_interrupted'))

process.once('uncaughtException',()=>finish('interrupted','app_supervisor_error'))
process.once('unhandledRejection',()=>finish('interrupted','app_supervisor_error'))
