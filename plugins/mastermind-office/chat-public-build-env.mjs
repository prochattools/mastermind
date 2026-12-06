import fs from 'node:fs'
import path from 'node:path'
import {parseEnv} from 'node:util'

// This optional owner-managed file is for values suitable for browser bundles.
// In particular, never load or forward the project's standard dotenv files.
export function readPublicBuildEnv(root){
 const file=path.join(root,'.env.mastermind')
 let fd
 try{
  fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
  const stat=fs.fstatSync(fd)
  if(!stat.isFile()||stat.uid!==process.getuid()||stat.nlink!==1||stat.size>8192)throw Error('Invalid public build settings.')
  const values=parseEnv(fs.readFileSync(fd,'utf8'))
  const entries=Object.entries(values)
  if(entries.length>40||entries.some(([key,val])=>
   !/^(?:APP_(?:URL|VERSION)|(?:NEXT_PUBLIC|VITE|PUBLIC)_[A-Z0-9_]{1,72})$/.test(key)||
   /SECRET|PASSWORD|TOKEN|CREDENTIAL|PRIVATE|DATABASE|API_KEY/.test(key)||
   val.length>1400||/[\x00-\x1f]|\$\{|-----BEGIN|(?:[a-z][a-z0-9+.-]*:\/\/[^/\s]*@)|\b(?:sk_live_|sk_test_|ghp_|github_pat_)/i.test(val)))throw Error('Only explicitly public, literal build settings can be used.')
  return Object.fromEntries(entries)
 }catch(e){
  if(e.code==='ENOENT')return {}
  throw Error('The local Mastermind public build settings file was rejected. No settings were sent to the build.')
 }finally{if(fd!==undefined)fs.closeSync(fd)}
}
