import {fileURLToPath} from 'node:url'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {configureOperator,loadOperatorConfig} from './operator-config.mjs'

const home=fs.realpathSync(os.homedir())
export function setupOperator(configFile, input) {
  if(typeof input!=='string'||Buffer.byteLength(input)>16384||
     configFile!==path.resolve(configFile)||!configFile.startsWith(home+'/')||
     fs.realpathSync(path.dirname(configFile))!==path.dirname(configFile))
    throw new Error('Choose a bounded private setup file inside your home.')
  const fd=fs.openSync(configFile,fs.constants.O_WRONLY|fs.constants.O_CREAT|fs.constants.O_EXCL|fs.constants.O_NOFOLLOW,0o600)
  try {
    try {fs.writeFileSync(fd,input);fs.fsyncSync(fd)} finally {fs.closeSync(fd)}
    return loadOperatorConfig(configFile,home)
  } catch(e) {fs.unlinkSync(configFile);throw e}
}
export async function makeOrigin(configFile,{keys,statusOnly=false}={}) {
  const config=configureOperator(configFile,home)
  const {originServer,auditOperation}=await import('./plugins/mastermind-office/chat-http.mjs')
  const {buildChatTools}=await import('./plugins/mastermind-office/chat-tools.mjs')
  const {discoverSources}=await import('./plugins/mastermind-office/chat-sources.mjs')
  const adapter=buildChatTools({projects:[],ownerChat:true,discover:discoverSources,
    mindStartupRoot:null,candidateParent:path.join(config.repositoryRoot,'Mastermind-candidates')})
  const surface=statusOnly?{
    tools:adapter.tools.filter(x=>x.name==='getWorkbenchStatus'),
    call(name,args,phase){
      if(name!=='getWorkbenchStatus')throw new Error('Only the read-only qualification status is available.')
      return adapter.call(name,args,phase)
    }
  }:adapter
  return originServer({...config,keys,adapter:surface,audit:auditOperation})
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
  const [command,file,port,...extra]=process.argv.slice(2)
  if(extra.length||!file)throw new Error('Use setup ABSOLUTE_CONFIG or serve ABSOLUTE_CONFIG LOOPBACK_PORT.')
  if(command==='setup'&&port===undefined){
    const chunks=[]
    let size=0
    for await(const chunk of process.stdin){
      size+=chunk.length
      if(size>16384)throw new Error('Configuration exceeds 16 KiB.')
      chunks.push(chunk)
    }
    const result=setupOperator(file,Buffer.concat(chunks).toString('utf8'))
    console.log(JSON.stringify({status:'configured',resourceHost:result.resourceHost}))
  }else if(command==='serve'&&/^[1-9][0-9]{0,4}$/.test(port??'')&&Number(port)<=65535&&Number(port)>=1024){
    const server=await makeOrigin(file)
    server.listen(Number(port),'127.0.0.1',()=>console.log('Configured Mastermind origin listening on loopback.'))
  }else throw new Error('Use setup ABSOLUTE_CONFIG or serve ABSOLUTE_CONFIG LOOPBACK_PORT.')
}
