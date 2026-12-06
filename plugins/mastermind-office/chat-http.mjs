import http from 'node:http'
import {randomUUID} from 'node:crypto'
import {state,readState,save} from '../mastermind-mcp/trust.mjs'
import path from 'node:path'
import {fileURLToPath,pathToFileURL} from 'node:url'
import {GitSyncError} from './chat-git-sync.mjs'
import {CommitScopeError} from './chat-structural-git.mjs'
import {buildChatTools,PathAccessError} from './chat-tools.mjs'
import {summaryResource,goalResource,readSummary} from './chat-ui.mjs'
import {OperationPolicyError,componentOf,originDiagnostic,safePhase} from './chat-operation-policy.mjs'
import {guidance,version} from './chat-orchestrator.mjs'

import dependencies from '../deps/transport.cjs'
const {Server,ListToolsRequestSchema,CallToolRequestSchema,ListResourcesRequestSchema,ReadResourceRequestSchema,McpError,ErrorCode,
 StreamableHTTPServerTransport,createRemoteJWKSet,jwtVerify}=dependencies

const operationOutcomes=new Set(['activated','needs_choice','pending','not_activated','queued','running','completed','failed','cancelled','interrupted','applied','not_applied','ready','stopped','not_started','verified','fetched','fast_forwarded','up_to_date','already_current','dispatched'])
export function auditOperation(event){
 const file=path.join(state,'chat-operation-diagnostics.json')
 const prior=readState(file,[])
 save(file,[...(Array.isArray(prior)?prior.slice(-63):[]),event])
}
const readCanaries=new Set(['getWorkbenchStatus','listWorkbenchBuildScripts'])
function beginTrace(body,audit){
 const method=body.method
 const tool=method==='tools/list'?'tools/list':method==='tools/call'?body.params?.name:null
 const operation=componentOf(tool)
 if(!operation&&!readCanaries.has(tool)&&tool!=='tools/list')return
 const requestId=randomUUID()
 let stored=false
 const note=(phase,outcome,ids={})=>{
  // Log only known method/tool names, phases, result codes and server-generated IDs.
  // Never log arguments, headers, source IDs, query text or raw provider output.
  try{
   if(audit){audit({requestId,at:new Date().toISOString(),tool,component:operation??'connector_probe',phase,outcome,...ids});return true}
  }catch{}
  return false
 }
 stored=note('http_ingress','authenticated')
 return {requestId,tool,operation,note,stored}
}
function workbenchServer(adapter,trace){
 const server=new Server({name:'mastermind',version},{capabilities:{tools:{},resources:{}},instructions:guidance})
 server.setRequestHandler(ListResourcesRequestSchema,async()=>({resources:[summaryResource,goalResource]}))
 server.setRequestHandler(ReadResourceRequestSchema,async({params})=>{
  if(![summaryResource.uri,goalResource.uri].includes(params.uri))throw new McpError(ErrorCode.InvalidParams,'Unknown Mastermind UI resource.')
  return readSummary(params.uri)
 })
 server.setRequestHandler(ListToolsRequestSchema,async()=>{
  trace?.note('tool_inventory','returned')
  return {tools:adapter.tools}
 })
 server.setRequestHandler(CallToolRequestSchema,async({params})=>{
  const event=trace?.tool===params.name?trace:undefined
  const component=event?.operation
  const requestId=event?.requestId
  let phase='dispatch'
  const note=(outcome,activationId,runId,reasonCode)=>event?.note(safePhase(phase),outcome,{
   ...(activationId?{activationId}:{}),...(runId?{runId}:{}),...(reasonCode?{reasonCode}:{})
  })
  note('received')
  try{
   let data=await adapter.call(params.name,params.arguments,p=>{phase=p})
   if(params.name==='getWorkbenchStatus'&&event){
    const sync=adapter.tools.filter(x=>['fetchWorkbenchGitUpstream','fastForwardWorkbenchGitUpstream'].includes(x.name))
    data={...data,connectorEvidence:{officeRequestId:requestId,officeReceivedAt:new Date().toISOString(),
     ingressReceiptStored:event.stored,advertisedGitActions:sync.map(x=>x.name),
     inventoryScope:'Office server tools/list only. ChatGPT may retain a separate tool list and separately authorize each action.'}}
   }
   note(operationOutcomes.has(data?.status)?data.status:'returned',data?.activationId,data?.runId)
   return {...(requestId?{_meta:{mastermindRequestId:requestId}}:{}),structuredContent:data,content:[{type:'text',text:JSON.stringify(data)}]}
  }
  catch(e){
   const typed=(e instanceof PathAccessError||e instanceof CommitScopeError||e instanceof OperationPolicyError||e instanceof GitSyncError)?e.details:undefined
   if(requestId&&component){
    const detail=originDiagnostic({component,phase,requestId,error:e,typed})
    phase=detail.phase
    note('rejected',undefined,undefined,detail.code)
    // Keep established typed public messages; never return unexpected provider/process errors here.
    const brief=typed&&e instanceof Error?e.message:detail.remediation
    return {isError:true,structuredContent:{...typed,...detail},
     content:[{type:'text',text:brief+' (Office reference '+requestId+').'}]}
   }
   note('rejected')
   return {isError:true,...(typed?{structuredContent:typed}:{}),content:[{type:'text',text:e instanceof Error?e.message:'Mastermind request was rejected.'}]}
  }
 })
 return server
}
export function originServer({audience,keys,adapter,audit,resourceHost,issuer,ownerEmail}){
 if(!resourceHost||!issuer||!ownerEmail||!adapter)throw Error('Missing configured origin policy.')
 if(!/^[a-f0-9]{64}$/.test(audience??''))throw Error('Set the exact Cloudflare Access application audience before starting.')
 const jwks=keys??createRemoteJWKSet(new URL(issuer+'/cdn-cgi/access/certs'),{timeoutDuration:3000})
 const challenge='Bearer resource_metadata="https://'+resourceHost+'/.well-known/oauth-protected-resource/mcp"'
 return http.createServer({requestTimeout:10000,headersTimeout:5000,maxHeaderSize:16384},async(req,res)=>{
  res.setHeader('Cache-Control','no-store')
  if(req.headers.host!==resourceHost&&req.headers.host!==resourceHost+':443'){res.writeHead(421).end();return}
  if(req.url!=='/mcp'){res.writeHead(404).end();return}
  if(req.headers.origin&&req.headers.origin!=='https://chatgpt.com'){res.writeHead(403).end();return}
  if(req.method!=='POST'){res.writeHead(405,{'Allow':'POST'}).end();return}
  try{
   const token=req.headers['cf-access-jwt-assertion']
   if(typeof token!=='string'||token.length>12000)throw Error('Missing assertion')
   const {payload}=await jwtVerify(token,jwks,{issuer,audience,algorithms:['RS256'],requiredClaims:['sub','iat','exp']})
   if(payload.type!=='app'||payload.email?.toLowerCase()!==ownerEmail)throw Error('Not owner')
  }catch{res.writeHead(401,{'WWW-Authenticate':challenge}).end();return}
  if(!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type']??'')){res.writeHead(415).end();return}
  let size=0
  const parts=[]
  try{
   for await (const chunk of req){
    size+=chunk.length
    if(size>65536){res.writeHead(413).end();return}
    parts.push(chunk)
   }
  }catch{if(!res.headersSent)res.writeHead(400).end();return}
  let body
  try{body=JSON.parse(Buffer.concat(parts).toString('utf8'))}catch{res.writeHead(400).end();return}
  if(!body||typeof body!=='object'||Array.isArray(body)){res.writeHead(400).end();return}
  const trace=adapter?beginTrace(body,audit):undefined
  const server=workbenchServer(adapter,trace)
  const transport=new StreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true})
  res.once('close',()=>void server.close())
  try{
   await server.connect(transport)
   await transport.handleRequest(req,res,body)
  }catch{if(!res.headersSent)res.writeHead(500).end();else res.end()}
 })
}
