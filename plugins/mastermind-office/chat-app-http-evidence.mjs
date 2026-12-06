import http from 'node:http'

const routePattern = /^\/(?:[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*(?:\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*)*\/?)?$/u
export const isEvidenceRoute = value => typeof value === 'string' && value.length <= 180 && routePattern.test(value)
const categories = new Map([
 ['text/html','html'], ['application/xhtml+xml','html'], ['text/plain','text'],
 ['application/json','json'], ['text/css','css'], ['application/javascript','javascript'],
 ['text/javascript','javascript'], ['image/png','png'], ['image/jpeg','jpeg'],
])
const maxBytes=256*1024

// The caller supplies only an already-owned Unix socket, never a URL, IP, or
// network-selected port. Do not retain response headers, status text, or body.
export function candidateHttpEvidence(socketPath, route, signal) {
 if(!isEvidenceRoute(route))throw Error('http_evidence_route_invalid')
 return new Promise(resolve=>{
  let settled=false, timer, request
  const finish=result=>{
   if(settled)return
   settled=true;clearTimeout(timer);request?.destroy();resolve(result)
  }
  const fail=reasonCode=>finish({status:'failed',reasonCode})
  timer=setTimeout(()=>fail('http_evidence_timeout'),2800)
  request=http.request({socketPath,path:route,method:'GET',agent:false,signal,headers:{
   host:'localhost',accept:'*/*','accept-encoding':'identity',connection:'close',
  },maxHeaderSize:8192},response=>{
   const n=response.statusCode
   if(!Number.isInteger(n)||n<200||n>599)return fail('http_evidence_invalid_status')
   const mime=response.headers['content-type']
   const mediaType=typeof mime==='string'?categories.get(mime.split(';',1)[0].trim().toLowerCase())??'other':'unspecified'
   // Redirect target is intentionally not returned, consulted, or followed.
   if(n>=300&&n<=399)return finish({status:'recorded',httpStatus:n,mediaType,redirect:true,bodyBytes:null})
   let bodyBytes=0
   response.on('data',data=>{
    bodyBytes+=data.length
    if(bodyBytes>maxBytes)fail('http_evidence_body_limit')
   })
   response.once('aborted',()=>fail('http_evidence_incomplete'))
   response.once('error',()=>fail('http_evidence_incomplete'))
   response.once('end',()=>finish(response.complete?{status:'recorded',httpStatus:n,mediaType,redirect:false,bodyBytes}:
    {status:'failed',reasonCode:'http_evidence_incomplete'}))
  })
  request.once('error',()=>fail(signal.aborted?'http_evidence_interrupted':'http_evidence_connection_failed'))
  request.end()
 })
}
