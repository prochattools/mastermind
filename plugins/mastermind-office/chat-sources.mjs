import fs from 'node:fs'
import path from 'node:path'
import {git,projectRoot} from '../mastermind-mcp/trust.mjs'

import {operatorConfig} from '../../operator-config.mjs'
import os from 'node:os'
const office=fs.realpathSync(os.homedir())
const repoBase=operatorConfig().repositoryRoot
const denied=/(?:^\.|^(?:Library|Applications|System|private|usr|bin|etc|node_modules|vendor|dist|build|coverage|keychains?|credentials?|secrets?|passwords?|backups?)$|^mastermind-(?:office-plugin|mcp-runtime|production-release)$)/i

export const label=name=>name.trim().toLowerCase().replace(/^(?:activate|select|open)\s+/,'').replace(/^the\s+/,'').replace(/\s+(?:repo(?:sitory)?|folder)$/,'').replace(/\s+/g,' ')
function parts(p){return p.split('/').filter(Boolean)}
function permitted(p,base=repoBase){
 return p.startsWith(base+'/')&&!parts(p.slice(base.length)).some(x=>denied.test(x))
}
function marker(root){
 try{const x=fs.lstatSync(path.join(root,'.git'));return x.isDirectory()||x.isFile()||x.isSymbolicLink()}catch(e){if(e.code==='ENOENT')return false;throw e}
}
function kindOf(root){
 if(marker(root)){
  if(git(root,['rev-parse','--show-toplevel']).trim()!==root)throw Error('Choose the exact Git checkout root.')
  return 'repo'
 }
 return 'folder'
}
export function identifySource(root,kind){
 if(root===office)throw Error('The operator home is not a project.');
 if(typeof root!=='string'||root===repoBase||!permitted(root)||root!==path.resolve(root)||root.length>1200)throw Error('Choose an exact ordinary folder within the configured repository directory, not the whole root or a protected system area.')
 const identity=projectRoot(root)
 const detected=kindOf(root)
 if(kind&&kind!=='any'&&kind!==detected)throw Error('The exact folder does not match the requested source type.')
 if(detected==='repo'&&!root.startsWith(repoBase+'/'))throw Error('Select a Git repository within the configured repository directory.')
 return {...identity,kind:detected}
}
export function boundPath(root,relative,{allowMissingParents=false,allowRepositorySystemPath=false}={}){
 if(typeof relative!=='string'||path.isAbsolute(relative))return false
 const components=relative.split('/')
 // The caller must authorize the exact leaf. Never use this for discovery or source activation.
 const repoSystem=allowRepositorySystemPath&&root.startsWith(repoBase+'/')&&components[0]==='system'&&components.length>1
 if(components.some((x,i)=>!x||x==='.'||x==='..'||(denied.test(x)&&!(repoSystem&&i===0))))return false
 const full=path.resolve(root,relative)
 if(!full.startsWith(root+'/')||!(repoSystem?permitted(root):permitted(full)))return false
 let p=root
 for(const part of relative.split('/').slice(0,-1)){
  p=path.join(p,part)
  try{const s=fs.lstatSync(p);if(!s.isDirectory()||s.isSymbolicLink()||marker(p))return false}catch(e){return allowMissingParents&&e.code==='ENOENT'}
 }
 return true
}
function walk(base,{branch,hit,max=35000,depth=12,limit=2500,firstDepth=false}){
 let entries=0,stopped=false,matchDepth=null
 const out=[]
 const todo=[[base,0]]
 for(let i=0;i<todo.length&&!stopped;i++){
  const [dir,n]=todo[i]
  if(firstDepth&&matchDepth!==null&&n>matchDepth)break
  let stream
  try{
   stream=fs.opendirSync(dir)
   for(let d;(d=stream.readSync());){
    if(++entries>max||out.length>=limit){stopped=true;break}
    if(denied.test(d.name)||d.isSymbolicLink())continue
    const full=path.join(dir,d.name)
    if(d.isDirectory()||d.isFile())if(hit(full,d)){out.push(full);matchDepth=n}
    if(n<depth&&d.isDirectory()&&branch(full))todo.push([full,n+1])
   }
  }catch{/* An unreadable branch fails closed. */}finally{stream?.closeSync()}
 }
 return {paths:out,truncated:stopped}
}
export function ordinaryFiles(root){
 return walk(root,{branch:p=>!marker(p),hit:(_p,d)=>d.isFile(),max:15000,depth:root===office?0:12,limit:2500}).paths.map(x=>path.relative(root,x))
}
export function discoverSources(name,kind){
 const key=label(name)
 const bases=[repoBase]
 let truncated=false
 const matches=[]
 for(const base of bases){
  const found=walk(base,{limit:16,max:45000,depth:12,firstDepth:true,
   branch:()=>true,
   hit:(p,e)=>{
    if(!e.isDirectory()||p===repoBase||label(e.name)!==key)return false
    try{identifySource(p,kind);return true}catch{return false}
   }
  })
  truncated||=found.truncated
  for(const p of found.paths){
   try{const r=identifySource(p,kind);matches.push({path:r.root,kind:r.kind,requiresApproval:true})}catch{}
  }
 }
 return {matches,truncated}
}
export function writeWithinControlBoundary(root,relative,blocked){
 let anchor=root
 for(let p=root;p!==office&&p.startsWith(office+'/');p=path.dirname(p)){
  if(marker(p)){anchor=p;break}
 }
 return !blocked.test(path.relative(anchor,path.join(root,relative)))&&
   !parts(path.relative(office,root)).some(x=>/^(?:launchagents|launchdaemons)$/i.test(x))
}
