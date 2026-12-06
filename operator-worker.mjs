import fs from 'node:fs'
import os from 'node:os'
import {configureOperator} from './operator-config.mjs'

const [file,originalDigest,kind,...args]=process.argv.slice(2)
const entries={
  discovery:'./plugins/mastermind-office/chat-discovery-worker.mjs',
  build:'./plugins/mastermind-office/chat-build-worker.mjs',
  shell:'./plugins/mastermind-mcp/worker.mjs'
}
if(!Object.hasOwn(entries,kind)||!/^[a-f0-9]{64}$/.test(originalDigest??''))throw Error('Unknown operator worker.')
const policy=configureOperator(file,fs.realpathSync(os.homedir()))
if(policy.fingerprint!==originalDigest)throw Error('Operator configuration changed before worker startup.')
const target=new URL(entries[kind],import.meta.url)
process.argv=[process.execPath,target.pathname,...args]
await import(target.href)
