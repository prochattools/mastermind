import {execFile} from 'node:child_process'
import {promisify} from 'node:util'
import {cleanText} from './trust.mjs'
const exec=promisify(execFile)
const script=`on run argv
  set reviewText to item 1 of argv
  set x to display dialog reviewText with title "Mastermind MCP • Owner approval" buttons {"Cancel", "Approve"} default button "Cancel" cancel button "Cancel" with icon caution giving up after 90
  if (gave up of x) is false and (button returned of x) is "Approve" then return "APPROVED"
  return "DENIED"
end run`
export async function approve(review,execute,ask=ownerDialog){
 const exact=cleanText(review,2200)
 if(!await ask(exact))throw Error('Owner approval was not recorded. No action was executed.')
 return execute()
}
export async function ownerDialog(exact){
 try{
  const r=await exec('/usr/bin/osascript',['-e',script,'--',exact],{timeout:95000,maxBuffer:8192})
  return r.stdout.trim()==='APPROVED'
 }catch{return false}
}
