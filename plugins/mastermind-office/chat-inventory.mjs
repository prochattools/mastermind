import path from 'node:path'
import os from 'node:os'
import {git} from '../mastermind-mcp/trust.mjs'
import {candidateInstallResidue,gitStatusGroups,ignoredGitKind} from './chat-status-policy.mjs'

const MAX_FILES=100, MAX_REFS=120, MAX_TREES=80
const future=rows=>rows.length>MAX_REFS
import {operatorConfig} from '../../operator-config.mjs'
const repoBase=operatorConfig().repositoryRoot+'/'
const safeDisplay=s=>typeof s==='string'&&s.length<=1200&&!/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(s)
function localGit(root,args,opts={}){
 try{return git(root,args,{maxBuffer:8*1024*1024,timeout:16000,...opts})}
 catch{throw Error('Git inventory could not be read within the time or size limit. No changes were made.')}
}
export function gitInventory(r,eligible){
 const root=r.root, records=localGit(root,['--no-replace-objects','-c','protocol.allow=never','--no-optional-locks','status','--porcelain=v2','--branch','--ahead-behind',...gitStatusGroups,'-z'],{env:{
  PATH:'/usr/bin:/bin',HOME:os.homedir(),GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',
  GIT_OPTIONAL_LOCKS:'0',GIT_TERMINAL_PROMPT:'0',GIT_NO_LAZY_FETCH:'1',GIT_PROTOCOL_FROM_USER:'0',LC_ALL:'C'
 }}).split('\0')
 const counts={entries:0,staged:0,unstaged:0,untracked:0,unmerged:0,hidden:0,ignored:0,ignoredDependencies:0,ignoredGenerated:0,generatedUntracked:0,otherUntracked:0}, files=[], generatedUntracked=[], seenResidue=new Set(), headers={}
 for(let i=0;i<records.length;i++){
  const line=records[i], kind=line[0]
  if(kind==='#'){
   const at=line.indexOf(' ',2)
   if(at>0)headers[line.slice(2,at)]=line.slice(at+1)
   continue
  }
  if(kind==='!'){counts.ignored++;const classKey=ignoredGitKind(line.slice(2));if(classKey)counts[classKey]++;continue}
  if(!['1','2','u','?'].includes(kind))continue
  const prefix=kind==='1'?8:kind==='2'?9:kind==='u'?10:1
  const fields=line.split(' ')
  const p=fields.slice(prefix).join(' '), from=kind==='2'?records[++i]:undefined
  const code=kind==='?'?'??':fields[1]
  counts.entries++
  if(kind==='?'){
   counts.untracked++
   const known=candidateInstallResidue(r,p)
   if(known){
    if(seenResidue.has(known)){counts.untracked--;counts.entries--;continue}
    seenResidue.add(known);counts.generatedUntracked++;counts.hidden++
    if(generatedUntracked.length<10)generatedUntracked.push({path:known,kind:'dependency_install_residue',gitIgnored:false})
    continue
   }
   counts.otherUntracked++
  }
  else{
   if(kind==='u')counts.unmerged++
   if(code[0]!=='.')counts.staged++
   if(code[1]!=='.')counts.unstaged++
  }
  if(!safeDisplay(p)||!eligible(r,p)||(from!==undefined&&(!safeDisplay(from)||!eligible(r,from)))){counts.hidden++;continue}
  if(files.length<MAX_FILES)files.push({path:p,...(from?{from}:{}),index:code[0],worktree:code[1],...(fields[2]?.startsWith('S')&&kind!=='?'?{submodule:fields[2]}:{})})
 }
 const upstream=safeDisplay(headers['branch.upstream'])?headers['branch.upstream']:null
 const ab=headers['branch.ab']?.match(/^\+(\d+) -(\d+)$/)
 const readRefs=namespace=>localGit(root,['for-each-ref','--count='+String(MAX_REFS+1),'--format=%(refname:short)%00%(objectname)%00%(upstream:short)%00%(symref:short)',namespace]).trimEnd().split('\n').filter(Boolean).map(row=>{
  const [name,head,upstream,symbolic]=row.split('\0')
  return {name,head,...(upstream?{upstream}:{}),...(symbolic?{symbolic}:{})}
 })
 const local=readRefs('refs/heads'),remote=readRefs('refs/remotes')
 const trees=localGit(root,['worktree','list','--porcelain','-z']).split('\0\0').filter(Boolean)
 const worktrees=trees.slice(0,MAX_TREES).map(record=>{
  const rows=record.split('\0'), p=rows[0].slice('worktree '.length)
  const inside=safeDisplay(p)&&path.normalize(p)===p&&(p===root||p.startsWith(repoBase))
  return {path:inside?p:null,current:p===root,head:rows.find(l=>l.startsWith('HEAD '))?.slice(5)??null,
   branch:rows.find(l=>l.startsWith('branch refs/heads/'))?.slice(18)??null,
   detached:rows.includes('detached'),locked:rows.some(l=>l==='locked'||l.startsWith('locked ')),
   prunable:rows.some(l=>l==='prunable'||l.startsWith('prunable ')),bare:rows.includes('bare')}
 })
 const truncated={files:counts.entries-counts.hidden>files.length,localBranches:future(local),remoteBranches:future(remote),worktrees:trees.length>worktrees.length}
 const comparison=ab?{ahead:Number(ab[1]),behind:Number(ab[2])}:null
 return {upstream,comparison,remoteSnapshot:'local tracking refs; no fetch',workingTree:{clean:counts.entries===0,countUnit:'Git entries; untracked and ignored directories can be grouped',counts,files,generatedUntracked,generatedUntrackedTruncated:counts.generatedUntracked>generatedUntracked.length},
  localBranches:local.slice(0,MAX_REFS),remoteBranches:remote.slice(0,MAX_REFS),worktrees,truncated}
}
