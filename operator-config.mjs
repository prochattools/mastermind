import fs from 'node:fs'
import {createHash} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import path from 'node:path'

const ordinary = /^(?!\.)(?!.*[\u0000-\u001f])[^/]+$/u
const domain = /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,63}$/
const prohibited = /^(?:Library|Applications|System|private|usr|bin|etc|node_modules|credentials?|secrets?|keychains?)$/i
function need(ok, message) { if (!ok) throw new Error(message) }
function keys(value, expected) {
  need(value && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length === expected.length && expected.every(k => Object.hasOwn(value, k)), 'Invalid operator configuration fields.')
}
function directory(value, home) {
  need(typeof value === 'string' && value.startsWith(home + '/') && value === path.resolve(value) && value.length < 1024, 'Choose an exact directory below the operator home.')
  const segments = value.slice(home.length + 1).split('/')
  need(segments.every(x => ordinary.test(x) && !prohibited.test(x)), 'Protected operator directory.')
  need(fs.realpathSync(value) === value, 'Use an ordinary directory without symlinks.')
  const s = fs.lstatSync(value)
  need(s.isDirectory() && s.uid === process.getuid() && !(s.mode & 0o022), 'Directory must be owned by the operator and not writable by others.')
  return value
}
function httpsHost(value, resource = false) {
  need(typeof value === 'string' && value.length < 300, 'Invalid HTTPS URL.')
  const u = new URL(value)
  need(domain.test(u.hostname) && u.protocol === 'https:' && !u.port &&
    value === (resource ? u.origin + '/mcp' : u.origin), 'Use a canonical HTTPS host or /mcp URL.')
  return u
}
export function loadOperatorConfig(file, home) {
  need(typeof home === 'string' && home === fs.realpathSync(home) && fs.lstatSync(home).uid === process.getuid(), 'Untrusted operator home.')
  need(typeof file === 'string' && file === path.resolve(file) && file.startsWith(home + '/') &&
    fs.realpathSync(path.dirname(file)) === path.dirname(file), 'Use a private configuration file under the operator home.')
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  let config, fingerprint
  try {
    const s = fs.fstatSync(fd)
    need(s.isFile() && s.nlink === 1 && s.uid === process.getuid() &&
      (s.mode & 0o777) === 0o600 && s.size > 0 && s.size <= 16384, 'Operator configuration must be a private regular file (0600).')
    const bytes=fs.readFileSync(fd)
    need(bytes.length===s.size,'Operator configuration changed while reading.')
    fingerprint=createHash('sha256').update(bytes).digest('hex')
    config = JSON.parse(bytes.toString('utf8'))
  } finally { fs.closeSync(fd) }
  const hasPreview=Object.hasOwn(config??{},'preview')
  keys(config, ['schemaVersion','repositoryRoot','stateDirectory','resourceUrl','auth',...(hasPreview?['preview']:[])])
  keys(config.auth, ['issuer','audience','ownerEmail'])
  need(config.schemaVersion === 1, 'Unknown operator configuration version.')
  const repositoryRoot = directory(config.repositoryRoot, home)
  const stateDirectory = directory(config.stateDirectory, home)
  need(![repositoryRoot,stateDirectory].some((v,i,a) => v === a[1-i] || v.startsWith(a[1-i]+'/')), 'Repository and private state directories must be disjoint.')
  need((fs.statSync(stateDirectory).mode & 0o777) === 0o700, 'Private state directory must be mode 0700.')
  need(![repositoryRoot,stateDirectory].some(root=>file.startsWith(root+'/')), 'Keep the operator configuration outside repositories and state.')

  const resource = httpsHost(config.resourceUrl, true)
  const issuer = httpsHost(config.auth.issuer)
  need(issuer.hostname.endsWith('.cloudflareaccess.com'), 'Use the operator’s Cloudflare Access team issuer.')
  need(typeof config.auth.audience === 'string' && /^[a-f0-9]{64}$/.test(config.auth.audience), 'Invalid application audience.')
  need(typeof config.auth.ownerEmail === 'string' && config.auth.ownerEmail.length < 255 &&
    /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9.-]+$/.test(config.auth.ownerEmail), 'Use an exact lowercase owner email.')
  let preview=null
  if(hasPreview){
    keys(config.preview,['root','githubOrigin','maintenanceVariable'])
    const root=directory(config.preview.root,home)
    need(root.startsWith(repositoryRoot+'/'),'The configured preview root must be inside repository scope.')
    need(typeof config.preview.githubOrigin==='string' && /^[a-z0-9._-]+\/[a-z0-9._-]+$/.test(config.preview.githubOrigin),'Choose an exact lowercase GitHub repository.')
    need(validMaintenanceVariable(config.preview.maintenanceVariable),'Choose a fixed uppercase maintenance-mode variable.')
    preview=Object.freeze({root,githubOrigin:config.preview.githubOrigin,maintenanceVariable:config.preview.maintenanceVariable})
  }
  return Object.freeze({repositoryRoot,stateDirectory,resourceHost:resource.hostname,issuer:issuer.origin,
    audience:config.auth.audience,ownerEmail:config.auth.ownerEmail,preview,home,file,fingerprint})
}

let active
export function configureOperator(file, home) {
  need(active === undefined, 'Operator configuration is immutable for this process.')
  active = loadOperatorConfig(file, home)
  return active
}
export function operatorConfig() {
  need(active !== undefined, 'Run operator setup before starting Mastermind.')
  return active
}

export function validMaintenanceVariable(value){
  return typeof value==='string' && /^[A-Z][A-Z0-9_]{0,40}_MAINTENANCE_MODE$/.test(value)
}
export function operatorWorkerArgs(kind,args){
  const c=operatorConfig()
  return [fileURLToPath(new URL('./operator-worker.mjs',import.meta.url)),c.file,c.fingerprint,kind,...args]
}
