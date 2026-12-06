import {committedNpmInputs} from './chat-npm-integrity.mjs'
import {OperationPolicyError} from './chat-operation-policy.mjs'
import {selectCompatibleRuntime} from './chat-runtime.mjs'
import fs from 'node:fs'
import path from 'node:path'
import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {git,projectPath,sha} from '../mastermind-mcp/trust.mjs'

const run=promisify(execFile)
const hash=/^[a-f0-9]{40}$/
const registry='https://registry.npmjs.org'
const env={PATH:'/usr/bin:/bin',HOME:'/var/empty',GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',
 GIT_CONFIG_NOSYSTEM:'1',GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1'}
const args=['--no-replace-objects','-c','core.hooksPath=/dev/null','-c','core.protectHFS=true','-c','core.fsmonitor=false','-c','protocol.allow=never','-c','protocol.file.allow=always']
export const npmTask='candidate-npm-ci'
const versionRange=/^[a-z0-9.*_+<>=~^| -]+$/i
const alias=/^npm:((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)@([a-z0-9.*_+<>=~^| -]+)$/i
const exists=p=>{try{fs.lstatSync(p);return true}catch(e){if(e.code==='ENOENT')return false;throw e}}

export async function makeCandidate({r,baseCommit,parent,register,validate}){
 if(r.kind!=='repo'||r.readmeOnly||r.identity.topLevelOnly||typeof baseCommit!=='string'||!hash.test(baseCommit)||
    git(r.root,['rev-parse','--show-toplevel']).trim()!==r.root)throw Error('Choose an active Git repository and its exact current commit.')
 if(git(r.root,['rev-parse','HEAD']).trim()!==baseCommit)throw Error('Source HEAD changed. Read Git status before creating a candidate.')
 try{fs.mkdirSync(parent,{mode:0o700})}catch(e){if(e.code!=='EEXIST')throw e}
 const safe=fs.lstatSync(parent)
 if(!safe.isDirectory()||safe.uid!==process.getuid()||(safe.mode&0o077)!==0||fs.realpathSync(parent)!==parent)throw Error('The private candidate directory is unavailable.')
 if(fs.readdirSync(parent).length>=50)throw Error('Candidate storage is full; retire old candidates from Office first.')
 const root=fs.mkdtempSync(path.join(parent,'candidate-'))
 const local=(...a)=>run('/usr/bin/git',[...args,'-C',root,...a],{env,timeout:25000,maxBuffer:65536})
 try{
  await local('init','--initial-branch=mastermind-candidate','--template=')
  // Candidate-local artifacts must not crowd Git inventory or integration preflight.
  const info=path.join(root,'.git','info')
  fs.mkdirSync(info,{recursive:true})
  fs.appendFileSync(path.join(info,'exclude'),'\n/node_modules/\n/.mastermind-npm-stage-*/\n/.mastermind-prisma-stage-*/\n',{mode:0o600})

  await local('fetch','--no-tags','--no-recurse-submodules','--no-write-fetch-head',r.root,baseCommit+':refs/mastermind/base')
  await local('reset','--hard',baseCommit)
  const out=await local('rev-parse','HEAD')
  if(out.stdout.trim()!==baseCommit||exists(path.join(root,'.git/objects/info/alternates'))||
     (await local('remote')).stdout.trim())throw Error('Candidate isolation did not verify.')
  validate()
  return register(root)
 }catch(e){
  fs.rmSync(root,{recursive:true,force:true})
  throw Error(e.cmd?'Could not create the isolated candidate from the exact commit. No source changes were made.':e.message)
 }
}
function loadJson(root,p,limit){
 const f=projectPath(root,p)
 if(fs.lstatSync(f).size>limit)throw Error('The candidate '+p+' exceeds the installer size limit.')
 const bytes=fs.readFileSync(f)
 if(bytes.length>limit)throw Error('The candidate '+p+' exceeds the installer size limit.')
 return {data:JSON.parse(bytes.toString('utf8')),bytes}
}
function standardDeps(entry){
 for(const field of ['dependencies','devDependencies','optionalDependencies','peerDependencies','requires']){
  if(entry[field]===undefined)continue
  if(!entry[field]||typeof entry[field]!=='object'||Array.isArray(entry[field]))throw Error('Unsupported npm dependency metadata.')
  for(const [name,spec] of Object.entries(entry[field])){
   if(!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(name)||
      typeof spec!=='string'||!spec||spec.length>200||!(versionRange.test(spec)||alias.test(spec)))
    throw Error('Candidate install supports registry package specs only; Git, file and URL dependencies are not supported.')
  }
 }
}
export function candidateInstallDefinition(r,network,{runtime:resolvedRuntime}={}){
 if(!r.candidate||r.readmeOnly||r.kind!=='repo')throw Error('Dependency installation is limited to isolated Mastermind candidates.')
 if(exists(path.join(r.root,'.npmrc'))||exists(path.join(r.root,'npm-shrinkwrap.json')))throw Error('Candidate install does not read custom registries, .npmrc or shrinkwrap.')
 if(git(r.root,['--literal-pathspecs','ls-files','--','package.json','package-lock.json']).trim().split('\n').sort().join(',')!=='package-lock.json,package.json')
  throw Error('The candidate needs a tracked package.json and package-lock.json.')
 const {bytes:p}=loadJson(r.root,'package.json',65536)
 const {data:lock,bytes:l}=loadJson(r.root,'package-lock.json',8*1024*1024)
 let pinned
 try{pinned=committedNpmInputs(r.root,p,l)}
 catch(e){
  if(e?.message!=='Commit candidate dependency or lockfile changes before installing.')throw e
  throw new OperationPolicyError('candidate_install_inputs_changed',e.message,
    'Review and commit only intended dependency or lockfile changes before installing. Uncommitted scripts alone do not block installation.')
 }
 const pkg=JSON.parse(pinned.manifest.toString('utf8'))
 if(pkg.workspaces||pkg.overrides||pkg.packageManager&&!/^npm@/.test(pkg.packageManager)||lock.lockfileVersion!==3||
    !lock.packages||Array.isArray(lock.packages)||typeof lock.packages!=='object'||lock.dependencies)
  throw Error('Candidate install requires npm lockfile v3 without workspaces or overrides.')
 standardDeps(pkg)
 const packages=[]
 for(const [name,row] of Object.entries(lock.packages)){
  if(!row||typeof row!=='object'||row.link||row.workspaces||row.overrides||
     (name&&!/^(?:node_modules\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/|$))+$/i.test(name)))
   throw Error('Candidate lockfile contains a non-registry path or workspace link.')
  standardDeps(row)
  if(name&&!/^[0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-z0-9.+-]+)?$/i.test(row.version??''))
   throw Error('Candidate lockfile contains a non-registry package version.')
  if(row.resolved!==undefined&&(typeof row.resolved!=='string'||typeof row.integrity!=='string'||!/^https:\/\/registry\.npmjs\.org\/(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+\/-\/[a-z0-9._-]+\.tgz$/i.test(row.resolved)||
      !/^sha(?:1|256|384|512)-[a-z0-9+/=]+$/i.test(row.integrity??'')))
   throw Error('Candidate lockfile contains a URL outside the public npm registry or a missing integrity digest.')
  if(name&&!row.inBundle){
   const resolvedName=row.name??name.split('node_modules/').at(-1)
   if(typeof resolvedName!=='string'||!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(resolvedName))
    throw Error('Candidate lockfile contains a non-registry package name.')
   if(!row.resolved)packages.push({url:registry+'/'+resolvedName.replace('/','%2f'),packument:true})
   packages.push({url:row.resolved??registry+'/'+resolvedName+'/-/'+resolvedName.split('/').at(-1)+'-'+row.version+'.tgz',integrity:row.integrity})
  }
 }
 const runtime=resolvedRuntime??selectCompatibleRuntime({pkg,lock})
 return {...runtime,task:npmTask,manifest:sha(p),installManifest:sha(pinned.manifest),lockVersion:sha(l),packageDir:'.',manager:'npm',install:true,
  packages,network:network===true,command:'npm ci --ignore-scripts --no-audit --no-fund --no-progress --fetch-retries=0 --fetch-timeout=15000 --userconfig="$HOME/candidate-user-config" --globalconfig="$HOME/candidate-global-config" --registry='+registry+
  ' --offline'}
}
