import path from 'node:path'
import fs from 'node:fs'
import {createRequire} from 'node:module'

const registry='https://registry.npmjs.org/'
const maxPerTarball=64*1024*1024
const maxTotal=1024*1024*1024
export async function fillPublicNpmCache({runtime,packages,cache,signal}){
 const local=fs.realpathSync(path.join(path.dirname(runtime),'npm'))
 const load=createRequire(local)
 const fetch=load('make-fetch-happen')
 let next=0,total=0
 const unique=[...new Map(packages.map(item=>[item.url,item])).values()]
 if(unique.length>3000)throw Error('Candidate lockfile exceeds the registry cache budget.')
 const abort=new AbortController()
 const cancel=()=>abort.abort()
 if(signal?.aborted)cancel()
 signal?.addEventListener('abort',cancel,{once:true})
 const timeout=setTimeout(cancel,180000)
 async function one({url,integrity,packument}){
  if(!url.startsWith(registry))throw Error('Registry cache input was not public npm.')
  const response=await fetch(url,{cachePath:path.join(cache,'_cacache'),cache:'reload',redirect:'error',retry:0,timeout:20000,
   signal:abort.signal,integrity,headers:{accept:packument?'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*':'*/*'}})
  if(response.status!==200)throw Error('Public npm registry returned HTTP '+response.status+'.')
  const declared=Number(response.headers.get('content-length'))
  if(declared>maxPerTarball){response.body.destroy();throw Error('An npm tarball exceeds the download limit.')}
  let size=0
  for await (const chunk of response.body){
   size+=chunk.length;total+=chunk.length
   if(size>maxPerTarball||total>maxTotal){response.body.destroy();throw Error('Public npm cache exceeds the download limit.')}
  }
 }
 try{
  let failed
  await Promise.all(Array.from({length:Math.min(8,unique.length)},async()=>{
   try{while(!abort.signal.aborted&&next<unique.length)await one(unique[next++])}
   catch(e){if(!failed)failed=e;cancel()}
  }))
  if(failed||abort.signal.aborted)throw Error(failed?.message??'Public npm caching was cancelled or timed out.')
 }finally{clearTimeout(timeout);signal?.removeEventListener('abort',cancel)}
}
