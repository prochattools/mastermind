import {committedNpmInputs} from './chat-npm-integrity.mjs'
import {OperationPolicyError} from './chat-operation-policy.mjs'
import fs from 'node:fs'
import path from 'node:path'
import https from 'node:https'
import {gunzipSync} from 'node:zlib'
import {git,projectPath,sha,state} from '../mastermind-mcp/trust.mjs'

const cdn='binaries.prisma.sh'
const engineHash=/^[a-f0-9]{40}$/
const fileHash=/^[a-f0-9]{64}$/
const prismaRelease=/^6\.\d+\.\d+$/
const schemaRelative=/^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\.prisma$/
const maxArchive=64*1024*1024, maxArtifact=128*1024*1024
const cacheBase=path.join(state,'prisma-engines-v1')
export const prismaTask='candidate-prisma-generate'

function fail(reason){throw Error(reason)}
function fileBytes(root,relative,max) {
 const file=path.join(root,relative)
 if(fs.realpathSync(file)!==file)fail('Prisma input is not inside the exact candidate or cache.')
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
 try{
  const info=fs.fstatSync(fd)
  if(!info.isFile()||info.nlink!==1||info.size>max)fail('Prisma input is not an ordinary file within its size limit.')
  const buf=Buffer.alloc(info.size)
  let offset=0
  while(offset<buf.length){
   const n=fs.readSync(fd,buf,offset,buf.length-offset,offset)
   if(!n)fail('Prisma input changed while being read.')
   offset+=n
  }
  if(fs.fstatSync(fd).size!==info.size)fail('Prisma input changed while being read.')
  return buf
 }finally{fs.closeSync(fd)}
}
function getJson(root,relative,max){return JSON.parse(fileBytes(root,relative,max).toString('utf8'))}
function optionalStat(p){try{return fs.lstatSync(p)}catch(e){if(e.code==='ENOENT')return null;throw e}}
function noExecutableConfig(root) {
 for(const entry of fs.readdirSync(root)){
  if(/^prisma\.config(?:\.|$)/i.test(entry))fail('Prisma candidate generation does not execute a project Prisma config.')
 }
 const config=optionalStat(path.join(root,'.config'))
 if(config&&(config.isSymbolicLink()||!config.isDirectory()||fs.readdirSync(path.join(root,'.config')).some(x=>/^prisma(?:\.|$)/i.test(x))))
  fail('Prisma candidate generation does not execute a project Prisma config.')
 const pkg=getJson(root,'package.json',65536)
 if(pkg.prisma?.generator||pkg.prisma?.config)fail('Prisma candidate generation does not execute a project Prisma config.')
}
function validateGeneratedTarget(root){
 for(const relative of ['node_modules','node_modules/.prisma','node_modules/.prisma/client']){
  const target=path.join(root,relative), info=optionalStat(target)
  if(info&&(!info.isDirectory()||info.isSymbolicLink()||fs.realpathSync(target)!==target))fail('Prisma output must remain in ordinary candidate node_modules.')
  if(relative.endsWith('/client')&&info){
   const queue=[[target,0]]
   let count=0
   for(const [directory,depth] of queue){
    if(depth>8)fail('Prisma output contains unexpected file layout.')
    for(const name of fs.readdirSync(directory)){
     if(++count>1024||name==='node_modules')fail('Prisma output contains unexpected file layout.')
     const file=path.join(directory,name), entry=fs.lstatSync(file)
     if(entry.isDirectory()&&!entry.isSymbolicLink())queue.push([file,depth+1])
     else if(!entry.isFile()||entry.nlink!==1)fail('Prisma output contains an unexpected link or special file.')
    }
   }
  }
 }
}
function prismaTokens(text) {
 // Keep string tokens intact, skip comments, and only recognize top-level generators.
 const tokens=[]
 const scan=/\s+|\/\/[^\r\n]*|\/\*[\s\S]*?\*\/|"(?:\\[\s\S]|[^"\\])*"|[A-Za-z_][A-Za-z0-9_]*|[^\s]/gy
 let m
 while((m=scan.exec(text))){
  if(!/^\s|^\/\/|^\/\*/.test(m[0]))tokens.push(m[0])
 }
 return tokens
}
const schemaModelDigest=bytes=>sha(JSON.stringify(prismaTokens(new TextDecoder('utf-8',{fatal:true}).decode(bytes))))
export function validatePrismaSchema(text) {
 const tokens=prismaTokens(text)
 let depth=0, generator
 for(let i=0;i<tokens.length;i++){
  const t=tokens[i]
  if(t==='"'||t==='/'&&tokens[i+1]==='*')fail('Prisma schema contains an unfinished string or comment.')
  if(depth===0&&t==='generator'){
   if(generator||!/^[A-Za-z_][A-Za-z0-9_]*$/.test(tokens[i+1]??'')||tokens[i+2]!=='{')
    fail('Prisma candidate generation accepts exactly one stock generator.')
   generator=tokens[i+1]
   let j=i+3
   const values=new Map()
   while(j<tokens.length&&tokens[j]!=='}'){
    const key=tokens[j++]
    if(values.has(key)||tokens[j++]!=='=')fail('Unsupported Prisma generator settings.')
    if(key==='binaryTargets'){
     if(tokens.slice(j,j+3).join('')!=='["native"]')fail('Prisma candidate generation supports only the native binary target.')
     values.set(key,'native');j+=3
    }else if(key==='provider'||key==='engineType')values.set(key,tokens[j++])
    else fail('Prisma candidate generation does not support custom output or generator settings.')
   }
   if(tokens[j]!=='}'||values.get('provider')!=='"prisma-client-js"'||
      values.has('engineType')&&values.get('engineType')!=='"library"')
    fail('Prisma candidate generation requires the stock native library client generator.')
   i=j
  }else if(t==='{')depth++
  else if(t==='}'&&--depth<0)fail('Prisma schema structure could not be verified.')
 }
 if(!generator||depth!==0)fail('Prisma schema must contain one complete stock generator.')
 return generator
}
function platformInfo(platform=process.platform,arch=process.arch) {
 if(platform!=='darwin'||!['arm64','x64'].includes(arch))fail('Prisma engine staging is restricted to the native macOS candidate runner.')
 const native=arch==='arm64'?'darwin-arm64':'darwin'
 return {platform:native,artifacts:[
  {kind:'library',remote:'libquery_engine.dylib.node',name:'libquery_engine-'+native+'.dylib.node',env:'PRISMA_QUERY_ENGINE_LIBRARY'},
  {kind:'schema',remote:'schema-engine',name:'schema-engine-'+native,env:'PRISMA_SCHEMA_ENGINE_BINARY'}
 ]}
}
export function candidatePrismaDefinition(r,schemaPath,network=false) {
 if(!r.candidate||r.readmeOnly||r.kind!=='repo')fail('Prisma generation is limited to isolated Mastermind candidates.')
 if(typeof network!=='boolean'||typeof schemaPath!=='string'||schemaPath.length>240||!schemaRelative.test(schemaPath))
  fail('Choose an exact candidate-relative .prisma schema and optional download mode.')
 const root=r.root
 projectPath(root,schemaPath)
 try{
  git(root,['--literal-pathspecs','ls-files','--error-unmatch','--',schemaPath,'package.json','package-lock.json'])
  git(root,['--literal-pathspecs','diff','--quiet','--no-ext-diff','--no-textconv','HEAD','--',schemaPath])
  git(root,['--literal-pathspecs','diff','--cached','--quiet','--no-ext-diff','--no-textconv','HEAD','--',schemaPath])
 }catch{
  throw new OperationPolicyError('candidate_prisma_schema_changed',
   'Prisma generation requires an unchanged tracked schema.',
   'Review the exact schema in HEAD, the index, and the checkout before generating.')
 }
 const manifestBytes=fileBytes(root,'package.json',65536)
 const lockBytes=fileBytes(root,'package-lock.json',8*1024*1024)
 // Same dependency/lock contract as npm. Prisma runs via its pinned CLI, not an
 // npm script, with autoinstall disabled. Project Prisma config stays forbidden.
 try{committedNpmInputs(root,manifestBytes,lockBytes)}
 catch(e){
  if(e?.message!=='Commit candidate dependency or lockfile changes before installing.')throw e
  throw new OperationPolicyError('candidate_prisma_inputs_changed',
   'Prisma requires committed dependency settings and an unchanged lockfile.',
   'Verify the exact dependency inputs and install receipt before generating Prisma.')
 }
 noExecutableConfig(root)
 validateGeneratedTarget(root)
 const schema=fileBytes(root,schemaPath,262144)
 const generator=validatePrismaSchema(new TextDecoder('utf-8',{fatal:true}).decode(schema))
 const lock=JSON.parse(lockBytes.toString('utf8'))
 if(lock.lockfileVersion!==3||!lock.packages)fail('Prisma candidate generation requires an npm v3 lockfile.')
 const get=(name)=>lock.packages['node_modules/'+name]?.version
 const version=get('prisma')
 const enginesVersion=get('@prisma/engines-version')
 const release=typeof enginesVersion==='string'&&enginesVersion.match(/^(6\.\d+\.\d+)-\d+\.([a-f0-9]{40})$/)
 if(!prismaRelease.test(version??'')||get('@prisma/client')!==version||get('@prisma/engines')!==version||!release||release[1]!==version||
    lock.packages['node_modules/@prisma/engines']?.dependencies?.['@prisma/engines-version']!==enginesVersion)
  fail('The package lock must pin matching Prisma 6 CLI, Client and engine packages.')
 const expected={prisma:version,'@prisma/client':version,'@prisma/engines':version,'@prisma/engines-version':enginesVersion}
 for(const [name,value] of Object.entries(expected)){
  let installed
  try{installed=getJson(root,'node_modules/'+name+'/package.json',65536)}catch{fail('Candidate Prisma packages are missing; complete candidate npm ci first.')}
  if(installed.name!==name||installed.version!==value)fail('Candidate Prisma installation does not match the lockfile.')
 }
 const cliVersion=sha(fileBytes(root,'node_modules/prisma/build/index.js',32*1024*1024))
 const {platform}=platformInfo()
 return {task:prismaTask,manager:'npm',prisma:true,packageDir:'.',schemaPath,schemaVersion:sha(schema),
  schemaModelVersion:schemaModelDigest(schema),manifest:sha(manifestBytes),lockVersion:sha(lockBytes),cliVersion,engineRevision:release[2],platform,prismaVersion:version,
  network,command:'node ./node_modules/prisma/build/index.js generate --schema='+schemaPath+' --generator='+generator}
}
function verifyCachePath(dir,create=false) {
 if(create)try{fs.mkdirSync(dir,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
 const safe=fs.lstatSync(dir)
 if(!safe.isDirectory()||safe.uid!==process.getuid()||(safe.mode&0o077)!==0||fs.realpathSync(dir)!==dir)
  fail('Prisma artifact cache is not an owner-only directory.')
}
function cachedArtifact(dir,artifact) {
 const digest=fileBytes(dir,artifact.name+'.sha256',128).toString('ascii').trim()
 const bytes=fileBytes(dir,artifact.name,maxArtifact)
 if(!fileHash.test(digest)||sha(bytes)!==digest)fail('Cached Prisma engine failed checksum verification.')
 return {digest,bytes}
}
function fetchBytes(relative,max,signal) {
 return new Promise((resolve,reject)=>{
  const req=https.get({hostname:cdn,port:443,path:relative,signal,timeout:20000,rejectUnauthorized:true,agent:false,headers:{'accept-encoding':'identity'}},res=>{
   if(res.statusCode!==200||res.headers.location){res.destroy();reject(Error('Official Prisma artifact server did not return the exact requested file.'));return}
   if(Number(res.headers['content-length'])>max){res.destroy();reject(Error('Official Prisma artifact exceeds the download limit.'));return}
   const chunks=[];let total=0
   res.on('data',part=>{
    total+=part.length
    if(total>max){res.destroy();reject(Error('Official Prisma artifact exceeds the download limit.'));return}
    chunks.push(part)
   })
   res.on('end',()=>resolve(Buffer.concat(chunks,total)))
   res.on('aborted',()=>reject(Error('Official Prisma artifact download was interrupted.')))
   res.on('error',reject)
  })
  req.on('timeout',()=>req.destroy(Error('Official Prisma artifact download timed out.')))
  req.on('error',reject)
 })
}
function checksum(bytes) {
 const digest=bytes.toString('ascii').trim().match(/^([a-f0-9]{64})(?:[ \t]+[^\r\n]+)?$/)?.[1]
 if(!digest)fail('Official Prisma artifact checksum is malformed.')
 return digest
}
async function downloadArtifact(prefix,artifact,signal,fetcher) {
 const base=prefix+'/'+artifact.remote
 const [compressedHash,rawHash,compressed]=await Promise.all([
  fetcher(base+'.gz.sha256',512,signal),fetcher(base+'.sha256',512,signal),fetcher(base+'.gz',maxArchive,signal)
 ])
 const digest=checksum(rawHash)
 if(sha(compressed)!==checksum(compressedHash))fail('Official Prisma archive failed checksum verification.')
 const bytes=gunzipSync(compressed,{maxOutputLength:maxArtifact})
 if(!bytes.length||sha(bytes)!==digest)fail('Official Prisma engine failed checksum verification.')
 return {bytes,digest}
}
export async function preparePrismaGeneration({root,definition,signal,cache=cacheBase,fetcher=fetchBytes}) {
 const {platform,artifacts}=platformInfo(), {engineRevision,network}=definition
 if(platform!==definition.platform||!engineHash.test(engineRevision??''))fail('Prisma engine platform or revision binding is invalid.')
 if(signal?.aborted)fail('Prisma preparation was cancelled.')
 verifyCachePath(cache,true)
 const platformDir=path.join(cache,platform), dir=path.join(platformDir,engineRevision)
 verifyCachePath(platformDir,true);verifyCachePath(dir,true)
 const prefix='/all_commits/'+engineRevision+'/'+platform
 const stage=fs.mkdtempSync(path.join(root,'.mastermind-prisma-stage-'))
 const stageIdentity=fs.lstatSync(stage)
 const env={PRISMA_GENERATE_SKIP_AUTOINSTALL:'1',PRISMA_HIDE_UPDATE_MESSAGE:'1',CHECKPOINT_DISABLE:'1',PRISMA_CLIENT_ENGINE_TYPE:'library'}
 let downloaded=0
 const wanted=new Map()
 const dispose=()=>{
  const current=optionalStat(stage)
  if(current&&current.dev===stageIdentity.dev&&current.ino===stageIdentity.ino&&
     current.isDirectory()&&!current.isSymbolicLink()&&fs.realpathSync(stage)===stage)
   fs.rmSync(stage,{recursive:true,force:true})
 }
 try{
  const fetchLimit=signal?AbortSignal.any([signal,AbortSignal.timeout(90000)]):AbortSignal.timeout(90000)
  for(const artifact of artifacts){
   let data
   try{data=cachedArtifact(dir,artifact)}catch{
    if(!network)fail('No verified Prisma engine cache for this revision and platform. Enable the bounded Prisma artifact download for this job.')
    data=await downloadArtifact(prefix,artifact,fetchLimit,fetcher)
    const temp=fs.mkdtempSync(path.join(dir,'.incoming-'))
    try{
     fs.writeFileSync(path.join(temp,'bytes'),data.bytes,{mode:0o500})
     fs.writeFileSync(path.join(temp,'digest'),data.digest+'\n',{mode:0o600})
     fs.renameSync(path.join(temp,'bytes'),path.join(dir,artifact.name))
     fs.renameSync(path.join(temp,'digest'),path.join(dir,artifact.name+'.sha256'))
    }finally{fs.rmSync(temp,{recursive:true,force:true})}
    downloaded++
   }
   const staged=path.join(stage,artifact.name)
   fs.writeFileSync(staged,data.bytes,{mode:0o500,flag:'wx'})
   env[artifact.env]=staged
   wanted.set(artifact.kind,data.digest)
  }
  return {env,dispose,verify({stdout='' }={}){
   if(!/Generated Prisma Client/.test(stdout))fail('Prisma did not report client generation.')
   validateGeneratedTarget(root)
   const output='node_modules/.prisma/client/'
   const index=fileBytes(root,output+'index.js',32*1024*1024).toString('utf8')
   if(!index.includes(engineRevision)||!fileBytes(root,output+'index.d.ts',32*1024*1024).length||
      getJson(root,output+'package.json',65536).version!==definition.prismaVersion)
    fail('Generated Prisma client version, engine revision or types could not be verified.')
   const currentSchema=fileBytes(root,definition.schemaPath,262144)
   if(sha(currentSchema)!==definition.schemaVersion||
      schemaModelDigest(fileBytes(root,output+'schema.prisma',262144))!==definition.schemaModelVersion)
    fail('Generated Prisma client schema does not match the unchanged candidate input.')

   if(sha(fileBytes(root,output+artifacts[0].name,maxArtifact))!==wanted.get('library'))fail('Generated Prisma client engine digest does not match the verified artifact.')
   return {verified:true,generatedClient:true,prismaVersion:definition.prismaVersion,engineRevision,enginePlatform:platform,
    engineSource:downloaded?'official-download':'verified-cache',schemaVersion:definition.schemaVersion,
    engineDigests:Object.fromEntries(wanted)}
  }}
 }catch(e){dispose();throw e}
}
