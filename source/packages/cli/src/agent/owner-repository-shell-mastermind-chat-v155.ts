import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { createHash, X509Certificate } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { evaluateConnectedRepositoryRoot } from '@mastermind/shared'
import { getActionTokenFilePath, getConfigDir } from '../utils/paths'

const sandbox = '/usr/bin/sandbox-exec'
const within = (root: string, target: string) => target === root || target.startsWith(root + path.sep)
const subpath = (value: string) => `(subpath ${JSON.stringify(value)})`
const literal = (value: string) => `(literal ${JSON.stringify(value)})`
// Seatbelt regular expressions have no inline case-insensitive flag.
const caseInsensitivePath = (expression: string) =>
  `(regex #"${expression.replace(/[a-z]/g, character => `[${character}${character.toUpperCase()}]`)}")`

function assertSourceRoot(root: string): void {
  const home = fs.realpathSync(os.homedir())
  const config = path.resolve(getConfigDir())
  if (root === '/' || root === home || within(root, home) ||
      within(root, config) || within(config, root) || evaluateConnectedRepositoryRoot(root) ||
      root.split(path.sep).some(part => part.toLowerCase() === 'mastermind.app')) {
    throw new Error('owner shell requires a registered project root outside protected runtime and custody state')
  }
}

function gitIdentity(root: string): { top: string; common: string } | undefined {
  const git = (flag: string) => execFileSync('/usr/bin/git', ['rev-parse', '--path-format=absolute', flag],
    { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3_000 }).trim()
  let top: string
  try { top = fs.realpathSync(git('--show-toplevel')) } catch (error) {
    if ((error as { status?: number }).status === 128 && !fs.existsSync(path.join(root, '.git'))) return undefined
    throw error
  }
  if (top !== root) return undefined
  return { top, common: fs.realpathSync(git('--git-common-dir')) }
}

export function ownerShellRoots(root: string, registeredWorktrees: readonly string[]): string[] {
  assertSourceRoot(root)
  const git = gitIdentity(root)
  if (!git) return [root]
  const main = path.dirname(git.common)
  assertSourceRoot(main)
  if (path.basename(git.common) !== '.git' || gitIdentity(main)?.common !== git.common) {
    throw new Error('owner shell could not bind the repository metadata to its registered worktree family')
  }
  const related = registeredWorktrees.filter(candidate => {
    try { return gitIdentity(candidate)?.common === git.common } catch { return false }
  })
  for (const candidate of related) assertSourceRoot(candidate)
  return [...new Set([root, git.common, ...related])]
}

// Executables and shell syntax are unrestricted. These rules apply to kernel
// operations performed by the shell or any descendant, including scripts.
// Stripe 16.0.0 and ESLint 8.57.1 ship these non-credential JS modules. Keep exceptions
// literal, digest-bound, read-only and available only for the Chat package jobs.
const buildDependencyModules = {
  'node_modules/stripe/esm/resources/Apps/Secrets.js': '44ebc2fca26ed314e946138a8e77fb47a38ae9842864bed0326f150c271a00d8',
  'node_modules/stripe/cjs/resources/Apps/Secrets.js': '61090d5fd0dbad59ce5504e5fd21a78c15afce31e47c897b561a8899b087f3eb',
  'node_modules/eslint/lib/source-code/token-store/backward-token-comment-cursor.js': '4a76cbd284d28a891f0aaaf57606580906d027289846b756ed7c472f4723dca5',
  'node_modules/eslint/lib/source-code/token-store/backward-token-cursor.js': 'a6bf1300f9e2e3911ad32ab414dcda55f2c7e9025a9303a46bf143a2b5fe4f5b',
  'node_modules/eslint/lib/source-code/token-store/cursor.js': '6f84310948fa8ae742c6064a6630869444baaedd696844c8c4364de1d5490e12',
  'node_modules/eslint/lib/source-code/token-store/cursors.js': '0c944d823044b8760d37a9398ef3661aef884118b6e0d646b9c115dee3d24d97',
  'node_modules/eslint/lib/source-code/token-store/decorative-cursor.js': '3a747170c57c370f37f8137e96ba6f2f8a9e6af607b55d3350fccb0bf3ff163b',
  'node_modules/eslint/lib/source-code/token-store/filter-cursor.js': 'c5730f98ba9c4fb0c8f7688c38ba723ea2e8599ddcf452e49e254747e2b8939e',
  'node_modules/eslint/lib/source-code/token-store/forward-token-comment-cursor.js': 'c1e9c66c153ccba75888b57ac0fdb8da212b1cc930ebfa7b474563bbbad79438',
  'node_modules/eslint/lib/source-code/token-store/forward-token-cursor.js': '2cb16a5449ae5ce894ded23ce2962758ac27b0fa807e92ab8424ac1ffad527e8',
  'node_modules/eslint/lib/source-code/token-store/index.js': 'c53af12545416e9756f169d167fbe0181ad5333619353da95844578933f71a2e',
  'node_modules/eslint/lib/source-code/token-store/limit-cursor.js': '198bb7a8b673c8495a4db345e7faf362ac2470affc2dd48b19aaa0d65f9e2dd1',
  'node_modules/eslint/lib/source-code/token-store/padded-token-cursor.js': '6690d476216a018ec1000c241f60a0feea1bf60b1bec9d291c037d792f30ee4d',
  'node_modules/eslint/lib/source-code/token-store/skip-cursor.js': '3c5e4fbd14f2ede6ea05c48793a0ed2426bd649e65f0f87f762da13ba2665b45',
  'node_modules/eslint/lib/source-code/token-store/utils.js': '4f6732c876f997f53c123713e3027b0769efe1b106026aed5db8b265bd8607d4',
}
function verifiedSdkReadPaths(root: string): string[] {
  return Object.entries(buildDependencyModules).flatMap(([relative, digest]) => {
    const file = path.join(root, relative)
    try {
      if (fs.realpathSync(file) !== file) return []
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
      try {
        const info = fs.fstatSync(fd)
        return info.isFile() && info.nlink === 1 && info.size < 65536 &&
          createHash('sha256').update(fs.readFileSync(fd)).digest('hex') === digest ? [literal(file)] : []
      } finally { fs.closeSync(fd) }
    } catch { return [] }
  })
}
type CandidateBuildScope = { tsxIpc?: boolean; dependencyReads?: readonly string[] }

function verifiedCandidateReadPaths(root: string, paths: readonly string[] | undefined): { sdk: string[]; certificates: string[] } {
  const result = { sdk: [] as string[], certificates: [] as string[] }
  if (!paths?.length) return result
  if (paths.length > 1024) throw Error('Candidate public dependency read scope is too large.')
  const dependencyRoot = path.join(root, 'node_modules')
  const knownPublicPart = /(?:^|\/)token-store\/[^/]+\.[cm]?js$/i
  for (const file of new Set(paths)) {
    if (typeof file !== 'string' || path.normalize(file) !== file || !file.startsWith(dependencyRoot + path.sep) ||
        fs.realpathSync(file) !== file) throw Error('Candidate dependency read escaped its verified scope.')
    const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
    try {
      const row = fs.fstatSync(fd)
      if (!row.isFile() || row.nlink !== 1 || row.size > 256 * 1024)
        throw Error('Candidate dependency read is not a bounded ordinary file.')
      if (knownPublicPart.test(file)) { result.sdk.push(literal(file)); continue }
      if (!/\.pem$/i.test(file)) throw Error('Unsupported candidate dependency read exception.')
      const data = fs.readFileSync(fd, 'utf8')
      const blocks = data.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g)
      if (!blocks?.length || blocks.length > 32 ||
          data.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, '').trim())
        throw Error('Candidate PEM exception requires public certificates only.')
      for (const block of blocks) new X509Certificate(block)
      result.certificates.push(literal(file))
    } finally { fs.closeSync(fd) }
  }
  return result
}

export function prepareOwnerRepositoryShell(root: string, related: readonly string[], network: boolean, chatPackageBuild = false, candidate?: CandidateBuildScope): {
  scratch: string
  toolBin?: string
  platformShell: string[]
} {
  if (process.platform !== 'darwin' || !fs.existsSync(sandbox)) {
    throw new Error('a macOS process boundary is required for owner repository shell')
  }
  const authorized = ownerShellRoots(root, related)
  const candidateScope = chatPackageBuild && !network ? candidate : undefined
  const candidateReads = verifiedCandidateReadPaths(root, candidateScope?.dependencyReads)
  // macOS sockaddr_un paths are short; a per-user TMPDIR can exceed the
  // socket limit before tsx adds its own namespace and PID.
  const scratch = fs.realpathSync(fs.mkdtempSync(candidateScope?.tsxIpc
    ? '/private/tmp/mastermind-chat-' : path.join(os.tmpdir(), 'mastermind-owner-shell-')))
  const home = fs.realpathSync(os.homedir())
  // Prefer a real toolchain over the /usr/bin xcrun shims, which require
  // host process introspection. Standard tools and repository binaries remain usable.
  const developerRoot = ['/Applications/Xcode.app/Contents/Developer', '/Library/Developer/CommandLineTools']
    .find(candidate => fs.existsSync(path.join(candidate, 'usr/bin/git')))
  const toolPaths = ['/System', '/usr', '/bin', '/sbin', '/Library/Developer', '/Library/Apple', '/Applications/Xcode.app/Contents/Developer', '/opt/homebrew',
    '/private/etc', '/private/var/db/timezone', path.join(home, '.nvm/versions/node'), path.dirname(process.execPath)]
  const readRoots = ['/', '/dev/null', '/dev/zero', '/dev/random', '/dev/urandom'].map(literal).concat([...new Set([...authorized, scratch, ...toolPaths])].map(subpath))
  const writeRoots = [...authorized, scratch].map(subpath)
  const state = [...new Set([path.resolve(getConfigDir()), path.resolve(getActionTokenFilePath()), path.join(home, '.mastermind'), path.join(home, '.config/mastermind'),
    path.join(home, 'Library/Application Support/Mastermind'), path.join(home, 'Library/Keychains'),
    path.join(home, 'Applications/Mastermind.app'), '/Applications/Mastermind.app'])]
  // Read the bundled runtime executable itself as a tool. Its containing app
  // is outside the effective write roots and may not be targeted by the shell.
  const stateExceptApps = state.filter(value => !value.endsWith('Mastermind.app'))
  const protectedNames = [
    '[.]envrc(/|$)|[.](ssh|gnupg|aws|azure|kube|docker|tcc|netrc|npmrc|pypirc|git[-_]credentials)(/|$)|keychains?(/|$)',
    'id_(rsa|dsa|ecdsa|ed25519)([.]|/|$)|[^/]+[.](pem|key|p12|pfx|ppk|jks|keystore)(/|$)',
    '[.](private[-_]config|mastermind|buildflow|workbench[-_](provider[-_]state|runtime|state))(/|$)',
    '[^/]*(recovery|release)[-_]custody[^/]*(/|$)|(runtime-state|lifecycle-receipts|recovery-snapshots)(/|$)'
  ]
  const sdkReads = chatPackageBuild && !network ? [...verifiedSdkReadPaths(root), ...candidateReads.sdk] : []
  // tsx uses exactly this child of the private, per-job TMPDIR. No peer
  // outside that namespace may bind or connect; IP socket operations stay denied.
  const tsxSockets = subpath(path.join(scratch, 'tsx-' + process.getuid()))
  const socketRules = candidateScope?.tsxIpc ? [
    `(allow network-bind network-inbound (local unix-socket ${tsxSockets}))`,
    `(allow network-outbound (remote unix-socket ${tsxSockets}))`
  ] : []
  const sdkName = caseInsensitivePath('(^|/)(credentials?([.]|/|$)|secrets?([.]|/|$)|(token|password|credential|key)[-_]store(/|$)|private[-_]keys?([.]|/|$))')
  const profile = [
    '(version 1)', '(allow default)',
    `(deny file-read-data (require-not (require-any ${readRoots.join(' ')})))`,
    `(deny file-write* (require-not (require-any ${writeRoots.join(' ')} ${literal('/dev/null')})))`,
    `(deny file-read-data file-write* ${stateExceptApps.map(subpath).join(' ')})`,
    `(deny file-write-unlink ${literal(root)} ${literal(path.join(root, '.git'))})`,
    `(deny file-write* ${caseInsensitivePath('(^|/)mastermind[.]app(/|$)')})`,
    `(deny file-write* ${state.filter(value => value.endsWith('Mastermind.app')).map(subpath).join(' ')})`,
    `(deny file-write* (require-all ${caseInsensitivePath('(^|/)[.]env([.]|/|$)')} (require-not ${caseInsensitivePath('(^|/)[.]env[.](example|sample|template|(local|development|production)[.]example)$')})))`,
    `(deny file-read-data${chatPackageBuild ? ' file-read-metadata file-test-existence' : ''} (require-all ${caseInsensitivePath('(^|/)[.]env([.]|/|$)')} (require-not ${caseInsensitivePath('(^|/)[.]env[.](example|sample|template|(local|development|production)[.]example)$')}))${chatPackageBuild ? ' (with errno ENOENT)' : ''})`,
    // Host-side Git readers must not inherit newly installed executable Git configuration.
    `(deny file-write* ${caseInsensitivePath('(^|/)[.]git/(config([.-][^/]+)?|hooks(/.*)?|worktrees/[^/]+/config[.]worktree)$')})`,
    `(deny file-write* ${sdkName})`,
    sdkReads.length ? `(deny file-read-data (require-all ${sdkName} (require-not (require-any ${sdkReads.join(' ')}))))` : `(deny file-read-data ${sdkName})`,
    ...protectedNames.flatMap((names, i) => {
      const match = caseInsensitivePath(`(^|/)(${names})`)
      return i === 1 && candidateReads.certificates.length ? [
        `(deny file-write* ${match})`,
        `(deny file-read-data (require-all ${match} (require-not (require-any ${candidateReads.certificates.join(' ')}))))`
      ] : [`(deny file-read-data file-write* ${match})`]
    }),
    `(deny file-read-data file-write* ${['/private/etc/master.passwd', '/private/etc/ssh', '/private/etc/security', '/private/etc/sudoers', '/private/etc/sudoers.d'].map(subpath).join(' ')})`,
    '(deny mach-lookup)', '(deny mach-register)', '(deny process-info* (require-not (target self)))',
    chatPackageBuild && !network ? '(deny signal (require-not (target same-sandbox)))' : '(deny signal (require-not (target self)))', '(deny system-privilege)',
    // Darwin setsid and setpgid: retain the supervisor's process-group ownership.
    '(deny syscall-unix (syscall-number 147))', '(deny syscall-unix (syscall-number 82))',
    network ? '(deny network-inbound) (deny network-outbound (remote ip "localhost:*") (remote unix-socket))' : '(deny network*)',
    ...socketRules
  ].join('\n')
  return { scratch, toolBin: developerRoot && path.join(developerRoot, 'usr/bin'), platformShell: [sandbox, '-p', profile, '/bin/sh', '-c'] }
}
