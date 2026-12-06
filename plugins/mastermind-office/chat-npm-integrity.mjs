import fs from 'node:fs'
import path from 'node:path'
import {spawn} from 'node:child_process'
import {X509Certificate,createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {git,projectRoot,readState,save,sha,state} from '../mastermind-mcp/trust.mjs'
import {fillPublicNpmCache} from './chat-npm-cache.mjs'
import {createNpmStage,finishNpmStage} from './chat-npm-stage.mjs'

const maxLock=8*1024*1024, maxManifest=65536, maxProofFile=131072, maxExceptions=96
const npmDiagnostic=/(?:\bTAR_(?:ENTRY_ERROR|ENTRY_INVALID|BAD_ARCHIVE|ABORT)\b|\bEINTEGRITY\b|\bnpm warn tar[^\n]*\b(?:ENOENT|EPERM|EACCES)\b)/i
const protectedAsset=/\/(?:token-store\/[^/]+\.(?:[cm]?js)|secrets?\.(?:[cm]?js))$|\.pem$/i
const blockedPrefix=/(?:^|\/)(?:\.(?:env(?:\.|\/|$)|git(?:\/|$)|ssh(?:\/|$)|aws(?:\/|$)|npmrc(?:\/|$))|(?:password|credential|key)[-_]store(?:\/|$))/i
const packagePath=/^(?:node_modules\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:\/|$))+$/i
const digest=/^[a-f0-9]{64}$/
const literal=p=>`(literal ${JSON.stringify(p)})`
const subtree=p=>`(subpath ${JSON.stringify(p)})`
const exists=p=>{try{return fs.lstatSync(p)}catch(e){if(e.code==='ENOENT')return null;throw e}}

function readBounded(file,bytes){
 const fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW)
 try{
  const s=fs.fstatSync(fd)
  if(!s.isFile()||s.nlink!==1||s.size>bytes)throw Error('Dependency input is not a bounded ordinary file.')
  const out=Buffer.allocUnsafe(s.size+1)
  let used=0
  while(used<out.length){
   const n=fs.readSync(fd,out,used,out.length-used,used)
   if(!n)break
   used+=n
  }
  if(used!==s.size)throw Error('Dependency input changed size during read.')
  return out.subarray(0,used)
 }finally{fs.closeSync(fd)}
}

function validateInputs(root,manifest,lockVersion){
 const inputs=[['package.json',maxManifest,manifest],['package-lock.json',maxLock,lockVersion]]
 return inputs.map(([name,max,expected])=>{
  const data=readBounded(path.join(root,name),max)
  if(!digest.test(expected??'')||sha(data)!==expected)throw Error('Candidate manifest or lockfile changed.')
  return data
 })
}

function safeSandbox(stage,exe,npm){
 const paths=[stage,...['/System','/usr','/bin','/Library/Apple','/Library/Developer','/opt/homebrew','/private/etc','/private/var/db/timezone'].map(p=>p),
  path.dirname(exe),path.dirname(path.dirname(npm))]
 const reads=[...new Set(paths)].map(subtree).concat(['/','/dev/null','/dev/random','/dev/urandom','/dev/zero'].map(literal))
 return ['(version 1)','(allow default)',
  `(deny file-read-data (require-not (require-any ${reads.join(' ')})))`,
  `(deny file-write* (require-not (require-any ${subtree(stage)} ${literal('/dev/null')})))`,
  '(deny file-read-data (subpath "/private/etc/ssh") (subpath "/private/etc/security") (literal "/private/etc/master.passwd") (literal "/private/etc/sudoers"))',
  `(deny process-exec (require-not ${literal(exe)}))`,
  '(deny network*)','(deny mach-lookup)','(deny mach-register)','(deny system-privilege)',
  '(deny signal (require-not (target same-sandbox)))','(deny process-info* (require-not (target self)))',
  '(deny syscall-unix (syscall-number 147))','(deny syscall-unix (syscall-number 82))'
 ].join('\n')
}

function runNpm(stage,runtime,cache,signal){
 if(process.platform!=='darwin'||!fs.existsSync('/usr/bin/sandbox-exec'))throw Error('Candidate npm requires the macOS process sandbox.')
 const exe=fs.realpathSync(runtime), npm=fs.realpathSync(path.join(path.dirname(runtime),'npm'))
 const args=['-p',safeSandbox(stage,exe,npm),exe,npm,'ci','--offline','--ignore-scripts','--no-audit','--no-fund',
  '--no-progress','--fetch-retries=0','--registry=https://registry.npmjs.org','--cache='+cache,
  '--userconfig='+path.join(stage,'empty-user-config'),'--globalconfig='+path.join(stage,'empty-global-config')]
 const env={PATH:path.dirname(exe)+':/usr/bin:/bin',HOME:stage,TMPDIR:path.join(stage,'tmp'),CI:'1',NO_COLOR:'1',
  GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_TERMINAL_PROMPT:'0'}
 return new Promise((resolve,reject)=>{
  const child=spawn('/usr/bin/sandbox-exec',args,{cwd:stage,env,detached:true,stdio:['ignore','pipe','pipe']})
  let stdout='',stderr='',bad=false,killTimer
  const stop=()=>{try{process.kill(-child.pid,'SIGTERM')}catch{}
   if(!killTimer)killTimer=setTimeout(()=>{try{process.kill(-child.pid,'SIGKILL')}catch{}},1500)}
  const timeout=setTimeout(stop,180000)
  const finish=()=>{clearTimeout(timeout);clearTimeout(killTimer);signal?.removeEventListener('abort',stop)}
  if(signal?.aborted)stop()
  signal?.addEventListener('abort',stop,{once:true})
  const collect=(which,chunk)=>{
   const previous=which==='stdout'?stdout:stderr
   // Look across chunk boundaries before retaining only the bounded tail.
   const s=previous.slice(-96)+chunk.toString('utf8')
   if(npmDiagnostic.test(s))bad=true
   if(which==='stdout')stdout=(previous+chunk.toString('utf8')).slice(-16000)
   else stderr=(previous+chunk.toString('utf8')).slice(-16000)
  }
  child.stdout.on('data',c=>collect('stdout',c))
  child.stderr.on('data',c=>collect('stderr',c))
  child.once('error',e=>{finish();reject(e)})
  child.once('close',code=>{finish();resolve({exitCode:code??1,stdout,stderr,damaged:bad})})
 })
}

function publicAsset(bytes,name){
 const body=bytes.toString('utf8')
 if(/\.pem$/i.test(name)){
  // Cert archives may carry comments or blank lines; there must be nothing
  // except syntactically valid public X.509 certificate blocks.
  const certs=body.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)
  if(!certs?.length||body.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g,'').trim())return false
  try{for(const cert of certs)new X509Certificate(cert);return true}catch{return false}
 }
 return !/(?:-----BEGIN [^-]+ KEY-----|\b(?:ghp_|github_pat_|sk_(?:live|test)_|xox[baprs]-)[A-Za-z0-9_-]{12,}|\bAKIA[A-Z0-9]{16}\b|\x00)/.test(body)
}

function ordinaryDirectory(p){
 const s=exists(p)
 return !!s?.isDirectory()&&s.uid===process.getuid()&&fs.realpathSync(p)===p
}

function applicable(row){
 const match=(items,value)=>!Array.isArray(items)||(!items.includes('!'+value)&&(items.includes(value)||items.every(x=>typeof x==='string'&&x.startsWith('!'))))
 return match(row.os,process.platform)&&match(row.cpu,process.arch)&&(!row.libc||process.platform==='linux')
}

export function inspectCandidateInstall(stage,lock,status){
 if(status.exitCode!==0||status.damaged||npmDiagnostic.test(status.stdout??'')||npmDiagnostic.test(status.stderr??''))
  throw Error('npm ci did not complete cleanly; dependency extraction or integrity checks failed. Existing dependencies were preserved.')
 const modules=path.join(stage,'node_modules')
 const wanted=Object.entries(lock.packages??{}).filter(([name])=>name)
 if(!exists(modules)&&!wanted.length)fs.mkdirSync(modules,{mode:0o700})
 if(!ordinaryDirectory(modules))throw Error('npm ci left no ordinary dependency directory.')
 const hiddenPath=path.join(modules,'.package-lock.json')
 const actual=exists(hiddenPath)?JSON.parse(readBounded(hiddenPath,maxLock)).packages:{}
 if(!actual||typeof actual!=='object'||Array.isArray(actual)||wanted.length>3000)throw Error('npm ci produced an invalid installed lockfile.')
 const entries=Object.entries(actual)
 for(const [name,row] of entries){
  if(!packagePath.test(name)||!Object.hasOwn(lock.packages,name)||typeof row!=='object'||!row||row.link)
   throw Error('npm ci installed an unexpected package location.')
  const expected=lock.packages[name]
  if(row.version!==expected.version||expected.integrity&&row.integrity!==expected.integrity)
   throw Error('npm ci installed a package that differs from its lock entry.')
 }
 let packages=0
 for(const [name,row] of wanted){
  if(!packagePath.test(name))throw Error('Unexpected lock path during dependency verification.')
  const base=path.join(stage,name)
  if(!ordinaryDirectory(base)){
   if(Object.hasOwn(actual,name)||(!row.optional&&applicable(row)))throw Error('npm ci is missing a locked dependency: '+name)
   continue
  }
  if(!Object.hasOwn(actual,name))throw Error('npm ci did not account for an installed dependency: '+name)
  const manifest=JSON.parse(readBounded(path.join(base,'package.json'),maxManifest))
  if(manifest.version!==row.version||manifest.name!==(row.name??name.split('node_modules/').at(-1)))throw Error('npm ci package metadata differs from the lockfile.')
  packages++
 }
 let files=0, walked=0
 const exceptions=[], todo=[modules]
 while(todo.length){
  const dir=todo.pop()
  const items=fs.opendirSync(dir)
  try{for(let item; (item=items.readSync());){
   if(++walked>450000)throw Error('Installed dependency tree exceeds the verification limit.')
   const f=path.join(dir,item.name), rel=path.relative(stage,f)
   if(item.isDirectory()){
    if(fs.realpathSync(f)!==f)throw Error('Dependency directory unexpectedly resolves through a link.')
    todo.push(f);continue
   }
   if(item.isSymbolicLink()){
    if(!fs.realpathSync(f).startsWith(modules+path.sep))throw Error('Dependency contains an out-of-scope symlink.')
    continue
   }
   if(!item.isFile()||fs.lstatSync(f).nlink!==1)throw Error('Dependency contains a nonordinary file.')
   files++
   if(typeof actual==='object'&&protectedAsset.test(rel)&&!blockedPrefix.test(rel)&&rel.length<=350){
    // Exception must be owned by an integrity-verified registry package,
    // not loose files in node_modules or a bundle without a verified digest.
    const pkg=rel.match(/^((?:node_modules\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*\/)+)/i)?.[1]?.slice(0,-1)
    if(!pkg||!Object.hasOwn(actual,pkg))continue
    try{
     const bytes=readBounded(f,maxProofFile)
     if(publicAsset(bytes,rel)&&exceptions.length<maxExceptions)exceptions.push({path:rel,sha256:sha(bytes)})
    }catch{/* No access exception if the contents cannot be verified. */}
   }
  }}finally{items.closeSync()}
 }
 return {verified:true,packages,files,exceptions}
}
const maxArchiveEntry=96*1024*1024,maxInflated=2*1024*1024*1024
export async function verifyInstalledArchives({stage,cache,runtime,signal}){
 const hiddenPath=path.join(stage,'node_modules','.package-lock.json')
 if(!exists(hiddenPath))return {files:0,assets:new Set()}
 const actual=JSON.parse(readBounded(hiddenPath,maxLock)).packages
 const load=createRequire(fs.realpathSync(path.join(path.dirname(runtime),'npm')))
 const cacache=load('cacache'),tar=load('tar'),fetch=load('make-fetch-happen')
 const queue=Object.entries(actual),limit={files:0,bytes:0},assets=new Set()
 const cachePath=path.join(cache,'_cacache')
 const sri=/^sha(?:1|256|384|512)-[a-z0-9+/=]+$/i
 const fromCache=(url,accept)=>fetch(url,{cachePath,cache:'only-if-cached',redirect:'error',retry:0,signal,headers:{accept}})
 async function sourceDigest(name,meta){
  if(sri.test(meta.integrity??''))return meta.integrity
  // npm-generated hidden lockfiles may omit integrity for registry-only
  // lock rows. Recover the exact version digest from the already cached
  // public packument, never from untrusted package contents.
  const pkg=meta.name??name.split('node_modules/').at(-1)
  if(typeof pkg!=='string'||!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i.test(pkg))
   throw Error('Installed package has no verified registry name.')
  const pack=await fromCache('https://registry.npmjs.org/'+pkg.replace('/','%2f'),'application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*')
  const dist=(await pack.json()).versions?.[meta.version]?.dist
  const url=dist?.tarball
  let integrity=dist?.integrity
  if(!integrity&&/^[a-f0-9]{40}$/i.test(dist?.shasum??''))integrity='sha1-'+Buffer.from(dist.shasum,'hex').toString('base64')
  if(!sri.test(integrity??'')||typeof url!=='string'||!/^https:\/\/registry\.npmjs\.org\/(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+\/-\/[a-z0-9._-]+\.tgz$/i.test(url))
   throw Error('Installed package has no verified archive digest: '+name)
  if(!await cacache.get.hasContent(cachePath,integrity)){
   const cached=await fromCache(url,'*/*')
   const blob=await cached.buffer()
   const algorithm=integrity.split('-')[0]
   if(blob.length>maxArchiveEntry||algorithm+'-'+createHash(algorithm).update(blob).digest('base64')!==integrity)
    throw Error('Cached npm archive integrity did not match the registry digest.')
   await cacache.put(cachePath,'mastermind:archive:'+url,blob,{integrity,algorithms:[algorithm]})
  }
  return integrity
 }
 async function check([name,meta]){
  if(meta.inBundle){
   const parent=name.slice(0,name.lastIndexOf('/node_modules/'))
   if(!parent||!actual[parent])throw Error('Installed bundle has no verified parent package.')
   return
  }
  const integrity=await sourceDigest(name,meta)
  const base=path.join(stage,name)
  if(!packagePath.test(name)||!ordinaryDirectory(base))throw Error('Archived dependency path is not inside isolated node_modules.')
  let problem
  const stream=cacache.get.stream.byDigest(cachePath,integrity)
  const parser=tar.list({strict:true,noResume:true})
  const done=new Promise((resolve,reject)=>{
   stream.on('error',reject);parser.on('error',reject);parser.on('end',()=>problem?reject(problem):resolve())
   parser.on('entry',entry=>{
    const fail=reason=>{if(!problem){problem=Error(reason);queueMicrotask(()=>{stream.destroy();parser.abort(problem)})}}
    if(signal?.aborted)fail('Candidate npm archive verification was cancelled.')
    if(!['File','OldFile','ContiguousFile'].includes(entry.type)||problem){entry.resume();return}
    const raw=entry.path
    const parts=raw.split('/').filter(x=>x&&x!=='.')
    const rel=parts.slice(1).join('/')
    if(raw.startsWith('/')||parts.some(x=>x==='..'||x.includes('\\'))){
     fail('An npm archive contains an unsafe path: '+name+'/'+raw.replace(/[\x00-\x1f\x7f]/g,'?').slice(0,200));entry.resume();return
    }
    if(parts.length<2){entry.resume();return}
    // npm may rename .gitignore to .npmignore or drop it if the latter
    // exists. Neither is needed to execute or inspect a dependency.
    if(parts.at(-1)==='.gitignore'||parts.at(-1)==='.npmignore'){entry.resume();return}
    if(rel.startsWith('node_modules/')){
     const nested=rel.match(/^((?:node_modules\/(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*\/)+)/i)?.[1]?.slice(0,-1)
     if(nested&&actual[name+'/'+nested]&&!actual[name+'/'+nested].inBundle){entry.resume();return}
    }
    if(!Number.isSafeInteger(entry.size)||entry.size<0||entry.size>maxArchiveEntry||
       ++limit.files>450000||(limit.bytes+=entry.size)>maxInflated){
     fail('Installed dependency archives exceed the verification budget.');entry.resume();return
    }
    const hash=createHash('sha256')
    entry.on('data',bytes=>hash.update(bytes))
    entry.on('end',()=>{
     if(problem)return
     try{
      const f=path.join(base,rel)
      if(!f.startsWith(base+path.sep)||fs.realpathSync(f)!==f)throw Error('invalid path')
      const installed=readBounded(f,maxArchiveEntry)
      if(installed.length!==entry.size||sha(installed)!==hash.digest('hex'))throw Error('digest mismatch')
      const installedPath=name+'/'+rel
      if(protectedAsset.test(installedPath)&&!blockedPrefix.test(installedPath)&&assets.size<300)assets.add(installedPath)
     }catch{fail('Installed dependency does not match its verified archive: '+name+'/'+rel.replace(/[\x00-\x1f\x7f]/g,'?').slice(0,200))}
    })
    entry.resume()
   })
   stream.pipe(parser)
  })
  try{await done}catch(e){stream.destroy();throw e}
 }
 // Sequential comparison keeps archive inflation and ordinary-file reads bounded.
 for(const item of queue){
  if(signal?.aborted)throw Error('Candidate npm archive verification was cancelled.')
  await check(item)
 }
 return {files:limit.files,assets}
}
const proofFile=root=>path.join(state,'chat-npm-proof-'+sha(root)+'.json')

// npm ci deliberately ignores lifecycle scripts. Those scripts can change between
// the install and a later build, including in an uncommitted review. Bind the
// proof to every other manifest field and to the exact lockfile on disk and HEAD.
export function dependencyManifest(bytes){
 if(bytes.length>maxManifest)throw Error('Dependency manifest exceeds its limit.')
 const data=JSON.parse(bytes.toString('utf8'))
 if(!data||typeof data!=='object'||Array.isArray(data))throw Error('Invalid dependency manifest.')
 const {scripts:_scripts,...rest}=data
 return sha(JSON.stringify(rest))
}

function committedFile(root,revision,name,limit){
 const b=git(root,['--no-replace-objects','show',revision+':'+name],{encoding:'buffer',maxBuffer:limit+1024})
 if(b.length>limit)throw Error('Committed dependency input exceeds its limit.')
 return b
}

// npm never consumes an uncommitted script body. The dependency universe and
// lock remain bound to HEAD; only scripts and JSON formatting may differ.
export function committedNpmInputs(root,workingManifest,workingLock){
 const manifest=committedFile(root,'HEAD','package.json',maxManifest)
 const lock=committedFile(root,'HEAD','package-lock.json',maxLock)
 const indexLock=committedFile(root,'','package-lock.json',maxLock)
 const indexManifest=committedFile(root,'','package.json',maxManifest)
 if(!lock.equals(workingLock)||!lock.equals(indexLock)||
    dependencyManifest(manifest)!==dependencyManifest(workingManifest)||
    dependencyManifest(manifest)!==dependencyManifest(indexManifest))
  throw Error('Commit candidate dependency or lockfile changes before installing.')
 return {manifest,lock}
}

function previousInstallManifest(root,proof,headManifest){
 if(sha(headManifest)===proof.manifest)return headManifest
 // Legacy receipts predate the dependency manifest digest. Accept only the
 // exact, already-attested manifest recovered from bounded local Git history.
 const revisions=git(root,['--no-replace-objects','log','-n','24','--format=%H','HEAD','--','package.json'],{maxBuffer:4096})
  .trim().split('\n').filter(rev=>/^[a-f0-9]{40,64}$/.test(rev))
 for(const rev of revisions){
  try{
   const candidate=committedFile(root,rev,'package.json',maxManifest)
   if(sha(candidate)===proof.manifest)return candidate
  }catch{/* A missing/oversized historical blob cannot authorize an exception. */}
 }
 throw Error('Could not establish the manifest for the verified install.')
}

function publishedProof({root,lockVersion,proofDir=state}){
 const identity=projectRoot(root)
 const file=path.join(proofDir,path.basename(proofFile(root)))
 const proof=readState(file,null)
 if(!proof||proof.root!==root||proof.device!==identity.device||proof.inode!==identity.inode)return {status:'missing'}
 if(proof.lockVersion!==lockVersion||!digest.test(lockVersion??'')||!digest.test(proof.manifest??'')||
    !Array.isArray(proof.exceptions)||proof.exceptions.length>maxExceptions)
  return {status:'stale'}
 try{
  const lock=readBounded(path.join(root,'package-lock.json'),maxLock)
  const manifest=readBounded(path.join(root,'package.json'),maxManifest)
  const committedLock=committedFile(root,'HEAD','package-lock.json',maxLock)
  const committedManifest=committedFile(root,'HEAD','package.json',maxManifest)
  if(sha(lock)!==proof.lockVersion||sha(committedLock)!==proof.lockVersion)throw Error('Lockfile changed.')
  if(sha(manifest)!==proof.manifest||sha(committedManifest)!==proof.manifest){
   const expected=proof.dependencyManifest??dependencyManifest(previousInstallManifest(root,proof,committedManifest))
   if(!digest.test(expected)||dependencyManifest(manifest)!==expected||dependencyManifest(committedManifest)!==expected)
    throw Error('An installation-relevant manifest field changed.')
  }
  if(proof.runtimeVersion!==undefined){
   const installed=path.join(root,'node_modules')
   const info=fs.lstatSync(installed)
   if(!digest.test(proof.runtimeVersion)||!ordinaryDirectory(installed)||info.dev!==proof.modulesDevice||info.ino!==proof.modulesInode)
    throw Error('Dependency artifact identity changed.')
  }
 }catch{return {status:'stale'}}
 return {proof,status:proof.runtimeVersion===undefined?'legacy':'verified'}
}

export function candidateDependencyRuntimeStatus({root,lockVersion,runtimeVersion,proofDir=state}){
 try{
  const result=publishedProof({root,lockVersion,proofDir})
  if(result.status==='verified'&&result.proof.runtimeVersion!==runtimeVersion)return {status:'different_runtime'}
  return {status:result.status}
 }catch{return {status:'stale'}}
}

export function candidateDependencyReadPaths({root,lockVersion,runtimeVersion,proofDir=state}){
 try{
  const {proof,status}=publishedProof({root,lockVersion,proofDir})
  if(!proof||status==='verified'&&runtimeVersion!==undefined&&proof.runtimeVersion!==runtimeVersion)return []
  return proof.exceptions.flatMap(({path:p,sha256})=>{
   try{
    if(typeof p!=='string'||p.length>350||!p.startsWith('node_modules/')||p!==path.normalize(p)||
       !protectedAsset.test(p)||blockedPrefix.test(p)||!digest.test(sha256))return []
    const f=path.join(root,p)
    if(fs.realpathSync(f)!==f)return []
    const bytes=readBounded(f,maxProofFile)
    return sha(bytes)===sha256&&publicAsset(bytes,p)?[f]:[]
   }catch{return []}
  })
 }catch{return []}
}

export async function runCandidateNpmInstall({root,runtime,runtimeVersion,manifest,installManifest,lockVersion,packages,network,signal,revalidate,proofDir=state}){
 if(runtimeVersion!==undefined&&!digest.test(runtimeVersion))throw Error('Invalid candidate dependency runtime identity.')
 const identity=projectRoot(root)
 const verifiedInstallInputs=()=>{
  const [workingManifest,workingLock]=validateInputs(root,manifest,lockVersion)
  if(installManifest===undefined)return [workingManifest,workingLock]
  const pinned=committedNpmInputs(root,workingManifest,workingLock)
  if(!digest.test(installManifest)||sha(pinned.manifest)!==installManifest)
   throw Error('Committed install manifest changed.')
  return [pinned.manifest,pinned.lock]
 }
 const [p,l]=verifiedInstallInputs()
 const target=path.join(root,'node_modules'), old=exists(target)
 if(old&&!ordinaryDirectory(target))throw Error('Existing candidate dependencies are not an ordinary directory; nothing was replaced.')
 const {id:stageId,stage}=createNpmStage(identity,proofDir)
 const cache=path.join(stage,'cache'), retired=path.join(stage,'retired-node-modules')
 let result={}, movedOld=false,published=false,keepStage=false
 try{
  fs.mkdirSync(cache,{mode:0o700})
  fs.mkdirSync(path.join(stage,'tmp'),{mode:0o700})
  fs.writeFileSync(path.join(stage,'package.json'),p,{mode:0o600})
  fs.writeFileSync(path.join(stage,'package-lock.json'),l,{mode:0o600})
  if(signal?.aborted)throw Error('Candidate npm installation was cancelled.')
  if(network)await fillPublicNpmCache({runtime,packages,cache,signal})
  result=await runNpm(stage,runtime,cache,signal)
  if(signal?.aborted)throw Error('Candidate npm installation was cancelled.')
  const integrity=inspectCandidateInstall(stage,JSON.parse(l.toString('utf8')),result)
  const archives=await verifyInstalledArchives({stage,cache,runtime,signal})
  integrity.archiveFiles=archives.files
  integrity.exceptions=integrity.exceptions.filter(x=>archives.assets.has(x.path))
  await revalidate()
  const now=projectRoot(root), before=exists(target)
  verifiedInstallInputs()
  if(now.device!==identity.device||now.inode!==identity.inode||!!old!==!!before||
     old&&(before.dev!==old.dev||before.ino!==old.ino||!ordinaryDirectory(target))||signal?.aborted)
   throw Error('Candidate changed before dependency publication.')
  try{
   if(old){fs.renameSync(target,retired);movedOld=true}
   fs.renameSync(path.join(stage,'node_modules'),target);published=true
   const output=fs.lstatSync(target)
   save(path.join(proofDir,path.basename(proofFile(root))),{...identity,manifest,lockVersion,dependencyManifest:dependencyManifest(p),exceptions:integrity.exceptions,
    ...(runtimeVersion!==undefined?{runtimeVersion,modulesDevice:output.dev,modulesInode:output.ino}:{})})
  }catch(e){
   try{
    if(published)fs.renameSync(target,path.join(stage,'node_modules'))
    if(movedOld)fs.renameSync(retired,target)
   }catch{keepStage=true;throw Error('Candidate dependency publication needs local recovery; previous dependencies were retained in staging.')}
   throw e
  }
  return {...result,status:'completed',details:{repositorySandbox:true},integrity}
 }catch(e){return {...result,status:signal?.aborted?'cancelled':'failed',exitCode:result.exitCode||1,
  stdout:result.stdout??'',stderr:[result.stderr,e.message].filter(Boolean).join('\n'),details:{repositorySandbox:true}}}
 finally{
  try{await finishNpmStage(stageId,{recovery:keepStage,base:proofDir})}
  catch{/* Preserve private staging if its provenance or candidate identity cannot be refreshed. */}
 }
}
