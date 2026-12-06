import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import {createHash,randomUUID} from 'node:crypto'
const types={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.json':'application/json','.png':'image/png','.jpg':'image/jpeg','.svg':'image/svg+xml'}
export async function launchStaticSurface(source,dir){
  assert(/^dist(?:\/[a-zA-Z0-9_-]+)*$/.test(dir),'Only a built dist/ directory is admitted.')
  const root=path.join(source,dir)
  assert(fs.realpathSync(root)===root&&root.startsWith(source+path.sep)&&fs.statSync(root).isDirectory(),'Unsafe build directory.')
  function read(rel){
    const absolute=path.join(root,rel)
    if(!absolute.startsWith(root+path.sep)||fs.realpathSync(absolute)!==absolute)throw Error('Outside built surface.')
    const fd=fs.openSync(absolute,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
    try{
      const s=fs.fstatSync(fd)
      if(!s.isFile()||s.nlink!==1||s.size>5*1024*1024)throw Error('Unsafe built asset.')
      return fs.readFileSync(fd)
    }finally{fs.closeSync(fd)}
  }
  read('index.html')
  let expectedHost=''
  const s=http.createServer((req,res)=>{
    if(req.headers.host!==expectedHost){res.statusCode=421;res.end();return}
    res.setHeader('Content-Security-Policy',"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
    res.setHeader('X-Content-Type-Options','nosniff')
    res.setHeader('Cache-Control','no-store')
    try{
      if(req.method!=='GET'&&req.method!=='HEAD'){res.statusCode=405;res.end();return}
      const pathname=decodeURIComponent((req.url??'/').split('?')[0])
      if(!pathname.startsWith('/')||pathname.includes('\\'))throw Error()
      const name=pathname==='/'?'index.html':pathname.slice(1)
      if(name.split('/').some(p=>!p||p.startsWith('.')||!/^[a-zA-Z0-9_.-]+$/.test(p)))throw Error()
      const type=types[path.extname(name)]
      if(!type)throw Error()
      res.setHeader('Content-Type',type)
      const body=read(name)
      res.end(req.method==='HEAD'?undefined:body)
    }catch{res.statusCode=404;res.end('Not found')}
  })
  s.requestTimeout=10000
  s.headersTimeout=10000
  await new Promise((resolve,reject)=>{
    s.once('error',reject);s.listen(0,'127.0.0.1',()=>resolve())
  })
  const a=s.address()
  assert(a&&typeof a==='object'&&a.address==='127.0.0.1')
  const stop=()=>{s.close();s.closeAllConnections()}
  try{
    expectedHost='127.0.0.1:'+a.port
    const url='http://'+expectedHost+'/'
    const response=await fetch(url,{redirect:'error',signal:AbortSignal.timeout(2000)})
    assert(response.ok&&Buffer.from(await response.arrayBuffer()).equals(read('index.html')))
    return {surfaceId:randomUUID(),url,stop}
  }catch(e){stop();throw e}
}
