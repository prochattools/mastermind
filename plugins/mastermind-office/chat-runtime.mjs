import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {createRequire} from 'node:module'
import {execFileSync} from 'node:child_process'
import {sha} from '../mastermind-mcp/trust.mjs'

const semver=createRequire(import.meta.url)('../deps/semver')
const cache=new Map()
const validLine=/^(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})\.(?:0|[1-9]\d{0,5})$/
const cellar='/opt/homebrew/Cellar'
const brewFamilies=['node@20','node@22','node@24','node']
const trustedBin=(root,candidate)=>path.isAbsolute(candidate)&&candidate.startsWith(root+'/')
const clean=(input,maxBuffer=128)=>({encoding:'utf8',env:{HOME:'/var/empty',PATH:path.dirname(input)+':/usr/bin:/bin'},cwd:'/private/tmp',timeout:4000,maxBuffer,stdio:['ignore','pipe','pipe']})

export function installedRuntimePaths(home=os.homedir()){
 const installs=path.join(home,'.nvm','versions','node')
 let names=[]
 try{names=fs.readdirSync(installs).filter(x=>x.startsWith('v')&&validLine.test(x.slice(1))).sort().slice(0,40)}catch{}
 const current=brewFamilies.map(family=>'/opt/homebrew/opt/'+family+'/bin/node')
 const retained=brewFamilies.flatMap(family=>{
  const dir=path.join(cellar,family)
  try{return fs.readdirSync(dir).filter(v=>/^[0-9]+\.[0-9]+\.[0-9]+(?:_[0-9]+)?$/.test(v)).sort().slice(0,12)
   .map(v=>path.join(dir,v,'bin','node'))}catch{return []}
 })
 return [...current,...retained,...names.map(n=>path.join(installs,n,'bin','node'))]
}

function inspectRuntime(candidate,home){
 try{
  const npmEntry=path.join(path.dirname(candidate),'npm')
  const rp=fs.realpathSync(candidate), npmPath=fs.realpathSync(npmEntry)
  const install=path.dirname(path.dirname(rp))
  const brew=trustedBin(cellar,rp)&&brewFamilies.includes(path.relative(cellar,rp).split(path.sep)[0])&&
   /^[0-9]+\.[0-9]+\.[0-9]+(?:_[0-9]+)?$/.test(path.basename(install))
  const nvm=path.dirname(install)===path.join(home,'.nvm','versions','node')&&path.basename(install).startsWith('v')&&validLine.test(path.basename(install).slice(1))
  if((!brew&&!nvm)||rp!==path.join(install,'bin','node')||npmPath!==path.join(install,'lib','node_modules','npm','bin','npm-cli.js'))return null
  const fingerprints=[rp,npmPath].map(f=>{
   const s=fs.statSync(f)
   if(!s.isFile()||![process.getuid(),0].includes(s.uid)||(s.mode&0o022)!==0)throw Error('Untrusted Node executable.')
   return [f,s.dev,s.ino,s.size,s.mode,s.ctimeMs,s.mtimeMs]
  })
  const key=JSON.stringify(fingerprints)
  if(cache.has(key))return cache.get(key)
  const nodeVersion=execFileSync(rp,['--version'],clean(rp)).trim().replace(/^v/,'')
  const npmVersion=execFileSync(rp,[npmPath,'--version'],clean(rp)).trim()
  if(!validLine.test(nodeVersion)||!validLine.test(npmVersion))return null
  const result={runtime:rp,nodeVersion,npmVersion,runtimeVersion:sha(key)}
  if(cache.size>80)cache.clear()
  cache.set(key,result)
  return result
 }catch{return null}
}

export function inspectInstalledRuntimes(home=os.homedir()){
 const seen=new Set()
 return installedRuntimePaths(home).flatMap(p=>{
  const observed=inspectRuntime(p,home)
  if(!observed||seen.has(observed.runtimeVersion))return []
  seen.add(observed.runtimeVersion)
  return [{...observed}]
 })
}

export function assertRuntimeInstalled(expected,{home=os.homedir()}={}){
 if(!expected||typeof expected.runtime!=='string')throw Error('The selected Node/npm runtime changed before execution.')
 const actual=inspectRuntime(expected.runtime,home)
 if(!actual||actual.runtime!==expected.runtime||actual.nodeVersion!==expected.nodeVersion||
    actual.npmVersion!==expected.npmVersion||actual.runtimeVersion!==expected.runtimeVersion)
  throw Error('The selected Node/npm runtime changed before execution.')
 return {...actual}
}

function applies(values,actual){
 return !Array.isArray(values)||(!values.includes('!'+actual)&&(!values.some(v=>typeof v==='string'&&!v.startsWith('!'))||values.includes(actual)))
}
function rules(pkg,lock,platform,arch){
 const requirements=[]
 const add=(field,value,origin)=>{
  if(value===undefined)return
  if(typeof value!=='string'||value.length>240||semver.validRange(value)===null)throw Error('Invalid '+field+' engine requirement in '+origin+'.')
  requirements.push({field,value,origin})
 }
 add('node',pkg?.engines?.node,'package.json')
 add('npm',pkg?.engines?.npm,'package.json')
 for(const [rel,entry] of Object.entries(lock?.packages??{})){
  if(!rel||!applies(entry?.os,platform)||!applies(entry?.cpu,arch))continue
  const label=/^[a-zA-Z0-9._@\/-]{1,200}$/.test(rel)?rel.replace(/^.*node_modules\//,''):'locked dependency'
  add('node',entry?.engines?.node,label)
  add('npm',entry?.engines?.npm,label)
 }
 return requirements
}

export function selectCompatibleRuntime({pkg={},lock,available,home=os.homedir(),platform=process.platform,arch=process.arch,nodeVersion,runtimeVersion}={}){
 if(nodeVersion!==undefined&&(typeof nodeVersion!=='string'||!validLine.test(nodeVersion)))throw Error('Use an exact installed Node version in x.y.z form.')
 if(runtimeVersion!==undefined&&(typeof runtimeVersion!=='string'||!/^[a-f0-9]{64}$/.test(runtimeVersion)||!nodeVersion))
  throw Error('The saved Node/npm runtime selection is invalid.')
 const requirements=rules(pkg,lock,platform,arch)
 const installed=available??inspectInstalledRuntimes(home)
 const candidates=installed.filter(x=>validLine.test(x.nodeVersion)&&validLine.test(x.npmVersion)&&semver.major(x.nodeVersion)>=20)
 // Stay on the oldest compatible supported major; on that major choose the latest installed patch.
 candidates.sort((a,b)=>semver.major(a.nodeVersion)-semver.major(b.nodeVersion)||semver.rcompare(a.nodeVersion,b.nodeVersion)||
   semver.rcompare(a.npmVersion,b.npmVersion))
 const availableVersions=[...new Set(candidates.map(x=>'Node '+x.nodeVersion+' / npm '+x.npmVersion))].join(', ')
 const selected=nodeVersion===undefined?candidates:candidates.filter(x=>x.nodeVersion===nodeVersion)
 if(nodeVersion&&!selected.length)throw Error('Requested Node '+nodeVersion+' is not installed as a trusted runtime. Installed: '+(availableVersions||'none')+'.')
 const requested=runtimeVersion===undefined?selected:selected.filter(x=>x.runtimeVersion===runtimeVersion)
 if(runtimeVersion&&!requested.length)throw Error('The pinned Node/npm runtime changed or is no longer installed. Select a current compatible runtime and reinstall candidate dependencies.')
 const pass=(x,r)=>semver.satisfies(r.field==='node'?x.nodeVersion:x.npmVersion,r.value)
 const candidate=requested.find(x=>requirements.every(r=>pass(x,r)))
 if(candidate)return {...candidate}
 const issues=requirements.filter(r=>!requested.some(x=>pass(x,r))).slice(0,6)
 const prefix=nodeVersion?'Requested Node '+nodeVersion+' is incompatible. ':'No installed compatible Node/npm runtime. '
 throw Error(prefix+(issues.length?issues.map(r=>r.origin+' requires '+r.field+' '+r.value).join('; '):
  'The package and lockfile engine ranges cannot be jointly satisfied.')+' Installed: '+(availableVersions||'none')+'.')
}

export function readNpmLockForRuntime(dir){
 const file=path.join(dir,'package-lock.json')
 let fd
 try{
  fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
  const s=fs.fstatSync(fd)
  if(!s.isFile()||s.nlink!==1||s.size>8*1024*1024)throw Error('Runtime selection needs an ordinary bounded npm lockfile.')
  const read=fs.readFileSync(fd)
  if(read.length>8*1024*1024)throw Error('Runtime selection needs a bounded npm lockfile.')
  return {lock:JSON.parse(read.toString('utf8')),lockVersion:sha(read)}
 }catch(e){if(e.code==='ENOENT')return {};throw e}
 finally{if(fd!==undefined)fs.closeSync(fd)}
}

export function observeRuntime(expected){
 const actual=inspectRuntime(process.execPath,os.homedir())
 if(!actual||actual.nodeVersion!==process.versions.node||(expected.nodeVersion!==undefined&&actual.nodeVersion!==expected.nodeVersion)||
   (expected.npmVersion!==undefined&&actual.npmVersion!==expected.npmVersion)||(expected.runtimeVersion!==undefined&&actual.runtimeVersion!==expected.runtimeVersion))
  throw Error('The selected Node/npm runtime changed before execution.')
 return {nodeVersion:actual.nodeVersion,npmVersion:actual.npmVersion}
}
