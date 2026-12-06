import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {git,state} from './trust.mjs'
// Normal Git push compares and updates the advertised remote ref atomically. This
// private hook ensures the advertised tip is also the exact one we preflighted.
export function pushWithExpectedTip(invoke,dir,auth,url,ref,sha,prev){
 const hooks=fs.mkdtempSync(path.join(dir,'push-guard-'))
 const env={MASTERMIND_PUSH_REF:ref,MASTERMIND_PUSH_SHA:sha,MASTERMIND_PUSH_PREV:prev||'0'.repeat(40)}
 try{
  fs.writeFileSync(path.join(hooks,'pre-push'),`#!/bin/sh
IFS=' ' read -r local_ref local_sha remote_ref remote_sha extra || exit 1
[ "$local_sha" = "$MASTERMIND_PUSH_SHA" ] &&
[ "$remote_ref" = "$MASTERMIND_PUSH_REF" ] &&
[ "$remote_sha" = "$MASTERMIND_PUSH_PREV" ] &&
[ -z "$extra" ] || exit 1
if IFS= read -r extra; then exit 1; fi
exit 0
`,{mode:0o700,flag:'wx'})
  return invoke([...auth,'-c','core.hooksPath='+hooks,'push','--no-force',url,sha+':'+ref],env)
 }finally{fs.rmSync(hooks,{recursive:true,force:true})}
}
export function githubTarget(root,branch,sha){
 assert(/^[a-f0-9]{40}$/.test(sha),'Supply the exact commit SHA.')
 assert(typeof branch==='string'&&branch.length<=120&&/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(branch)&&!branch.includes('..')&&branch.split('/').every(x=>x&&!x.startsWith('.')&&!x.endsWith('.lock')),'Supply one exact destination branch.')
 const ref='refs/heads/'+branch
 const getRemote=()=>git(root,['remote','get-url','--push','origin']).trim()
 const configured=getRemote()
 const m=configured.match(/^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9._-]+\/[A-Za-z0-9._-]+?)(?:\.git)?$/)
 if(!m)throw Error('The approved project must have an exact GitHub origin.')
 const repo=m[1]
 const url='https://github.com/'+repo+'.git'
 const head=()=>git(root,['rev-parse','HEAD']).trim()
 assert.equal(head(),sha,'Commit must be current checked-out HEAD.')
 const d=fs.mkdtempSync(path.join(state,'gh-'))
 const env={PATH:'/opt/homebrew/bin:/usr/bin:/bin',HOME:os.homedir(),GH_HOST:'github.com',GH_PROMPT_DISABLED:'1',
  GIT_CONFIG_GLOBAL:'/dev/null',GIT_CONFIG_SYSTEM:'/dev/null',GIT_CONFIG_NOSYSTEM:'1',GIT_TERMINAL_PROMPT:'0'}
 function invoke(args,extra={}){
  try{return execFileSync('/usr/bin/git',['-c','core.hooksPath=/dev/null','-c','http.followRedirects=false',...args],{cwd:d,env:{...env,...extra},
   timeout:22000,encoding:'utf8',stdio:['ignore','pipe','pipe'],maxBuffer:65536}).trim()}
  catch{throw Error('GitHub operation did not verify; inspect the destination before retrying.')}
 }
 const auth=['-c','credential.helper=','-c','credential.helper=!/opt/homebrew/bin/gh auth git-credential']
 const remote=()=>invoke([...auth,'ls-remote','--refs',url,ref]).split(/\s/)[0]||''
 try{
  invoke(['init','--bare','--quiet','--template='])
  invoke(['check-ref-format',ref])
  invoke(['-c','protocol.file.allow=always','fetch','--no-tags','--no-write-fetch-head',root,sha])
  const prev=remote()
  if(prev)invoke(['merge-base','--is-ancestor',prev,sha])
  return {repo,branch,sha,prev,dispose:()=>fs.rmSync(d,{recursive:true,force:true}),send(){
   assert.equal(head(),sha,'The local HEAD changed.')
   assert.equal(getRemote(),configured,'The configured remote changed.')
   assert.equal(remote(),prev,'The GitHub ref changed; no push was attempted.')
   if(prev)invoke(['merge-base','--is-ancestor',prev,sha])
   if(prev!==sha)pushWithExpectedTip(invoke,d,auth,url,ref,sha,prev)
   assert.equal(remote(),sha,'Destination did not verify.')
   return {repo,branch,commitSha:sha,verified:true,alreadyPresent:prev===sha}
  }}
 }catch(e){fs.rmSync(d,{recursive:true,force:true});throw e}
}
