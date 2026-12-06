import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import {createHash,randomUUID} from 'node:crypto'
import {execFileSync} from 'node:child_process'
const home=fs.realpathSync(os.homedir())
import {operatorConfig} from '../../operator-config.mjs'
export const state=operatorConfig().stateDirectory
if(!fs.existsSync(state))fs.mkdirSync(state,{mode:0o700})
const st=fs.lstatSync(state)
if(!st.isDirectory()||st.isSymbolicLink()||st.uid!==process.getuid()||(st.mode&0o077)!==0)throw Error('Private workbench state is unavailable.')
export function sha(bytes){return createHash('sha256').update(bytes).digest('hex')}
export function save(file,value){
 const tmp=file+'.'+randomUUID()+'.tmp'
 const fd=fs.openSync(tmp,'wx',0o600)
 try{fs.writeFileSync(fd,JSON.stringify(value,null,2)+'\n');fs.fsyncSync(fd)}finally{fs.closeSync(fd)}
 fs.renameSync(tmp,file)
}
export function readState(file,defaultValue){
 try{
  const info=fs.lstatSync(file)
  if(!info.isFile()||info.isSymbolicLink()||info.uid!==process.getuid()||(info.mode&0o077)!==0||info.size>2*1024*1024)throw Error('Invalid owner state file.')
  return JSON.parse(fs.readFileSync(file,'utf8'))
 }catch(e){if(e.code==='ENOENT')return defaultValue;throw e}
}
const protectedRoot=/(?:^|\/)(?:\.mastermind[^/]*|\.config|\.ssh|\.aws|\.codex|\.git|Library|Applications|System|private|usr|bin|etc)(?:\/|$)/i
const protectedPart=/(?:^\.|password|secret|credential|private.?key|\.pem$|\.p12$|\.key$)/i
export function projectRoot(p){
 if(typeof p!=='string'||p.length>1500||!/^[\x20-\x7e]+$/.test(p)||p!==path.resolve(p)||protectedRoot.test(p))throw Error('Choose a real, exact project directory outside protected host folders.')
 const real=fs.realpathSync(p)
 if(real!==p||p==='/'||p===home||home.startsWith(p+'/')||!p.startsWith(home+'/'))throw Error('The project must be an exact local owner directory, not the home directory or a symlink.')
 const row=fs.lstatSync(p)
 if(!row.isDirectory()||row.uid!==process.getuid())throw Error('The project must be owned by the local user.')
 return {root:p,device:row.dev,inode:row.ino}
}
export function sourceId(root){return 'repo-'+sha(root).slice(0,20)}
export function source(id){
 const registered=readState(path.join(state,'sources.json'),{})
 if(typeof id!=='string'||!/^repo-[a-f0-9]{20}$/.test(id)||!Object.hasOwn(registered,id))throw Error('Choose an explicitly registered source.')
 const r=registered[id]
 const now=projectRoot(r.root)
 if(now.device!==r.device||now.inode!==r.inode)throw Error('Source identity changed; register it again.')
 return now.root
}
export function cleanText(s,max=1600){
 if(typeof s!=='string'||!s||s.length>max||/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(s))throw Error('The review text is too long or contains control characters.')
 return s
}
export function projectPath(root,p,missing=false){
 if(typeof p!=='string'||p.length>400||p.startsWith('/')||p.includes('\\')||p.split('/').some(c=>!c||c==='..'||protectedPart.test(c))||/[\x00-\x1f]/u.test(p))throw Error('Path is outside the ordinary project content scope.')
 const target=path.join(root,p)
 if(fs.realpathSync(path.dirname(target))!==path.dirname(target))throw Error('Symlink parent is outside the trusted path.')
 try{
  const info=fs.lstatSync(target)
  if(info.isSymbolicLink()||!info.isFile()||info.nlink!==1)throw Error('Only ordinary non-linked project files are accepted.')
 }catch(e){if(e.code!=='ENOENT'||!missing)throw e}
 return target
}
export function git(root,argv,opts={}){
 return execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','core.fsmonitor=false','-c','commit.gpgsign=false','-C',root,...argv],{
  env:{PATH:'/usr/bin:/bin',HOME:home,GIT_CONFIG_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0'},timeout:15000,encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:2*1024*1024,...opts
 })
}
