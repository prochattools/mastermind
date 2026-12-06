import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import { promises as fsp } from 'node:fs'
import path from 'node:path'
import { throwIfAborted } from './abort-signal'

export type WorkbenchTargetFreshnessBinding = {
  repositoryIdentityId: string
  worktreeIdentityId: string
  observationFingerprint: string
  snapshotId: string
}

export type WorkbenchTargetVersion = {
  sourceId: string
  sourceIdentity: string
  path: string
  exists: boolean
  byteHash: string | null
  sizeBytes: number
  mode: number | null
  tracked: boolean
  head: string | null
  freshness?: WorkbenchTargetFreshnessBinding
  version: string
}

function git(sourceRoot: string, args: string[]): string {
  return execFileSync('git', args, { cwd: sourceRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1500 }).trim()
}

export function getWorkbenchTargetVersion(sourceId: string, sourceRoot: string, relativePath: string, freshness?: WorkbenchTargetFreshnessBinding, contentBytes?: Buffer): WorkbenchTargetVersion {
  const root = fs.realpathSync(sourceRoot)
  const rel = relativePath.replace(/\\/g, '/').replace(/^\.\//, '')
  const fullPath = path.resolve(root, rel)
  const fromRoot = path.relative(root, fullPath)
  if (!rel || fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) throw new Error('TARGET_PATH_BLOCKED')
  let head: string | null = null
  try { head = git(root, ['rev-parse', 'HEAD']) } catch { /* non-Git sources remain readable, but do not gain commit authority */ }
  const sourceIdentity = createHash('sha256').update(`${sourceId}\0${root}`).digest('hex')
  let exists = false
  let byteHash: string | null = null
  let sizeBytes = 0
  let mode: number | null = null
  try {
    const stat = fs.lstatSync(fullPath)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('TARGET_SYMLINK_OR_NONFILE_BLOCKED')
    const bytes = contentBytes ?? fs.readFileSync(fullPath)
    exists = true
    byteHash = createHash('sha256').update(bytes).digest('hex')
    sizeBytes = bytes.byteLength
    mode = stat.mode & 0o777
  } catch (error) {
    if (error instanceof Error && error.message === 'TARGET_SYMLINK_OR_NONFILE_BLOCKED') throw error
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    if (code !== 'ENOENT') throw error
  }
  let tracked = false
  if (head) {
    try { git(root, ['ls-files', '--error-unmatch', '--', rel]); tracked = true } catch { tracked = false }
  }
  // Keep the exact P1 snapshot as signed-off read provenance alongside the
  // version. CAS itself is intentionally target-scoped: a change to unrelated
  // repository/index state must not invalidate unchanged target bytes.
  const version = createHash('sha256').update(JSON.stringify({ sourceIdentity, path: rel, exists, byteHash, sizeBytes, mode, tracked })).digest('hex')
  return { sourceId, sourceIdentity, path: rel, exists, byteHash, sizeBytes, mode, tracked, head, ...(freshness ? { freshness } : {}), version }
}

function gitAsync(sourceRoot: string, args: string[], signal?: AbortSignal): Promise<string> {
  throwIfAborted(signal)
  return new Promise((resolve, reject) => {
    execFile('git', args, {
      cwd: sourceRoot,
      encoding: 'utf8',
      timeout: 1_500,
      maxBuffer: 1024 * 1024,
      signal
    }, (error, stdout) => {
      if (error) reject(error)
      else resolve(stdout.trim())
    })
  })
}

async function optionalGitAsync(sourceRoot: string, args: string[], signal?: AbortSignal): Promise<string | undefined> {
  try {
    const result = await gitAsync(sourceRoot, args, signal)
    throwIfAborted(signal)
    return result
  } catch {
    throwIfAborted(signal)
    return undefined
  }
}

/**
 * Compute the same target-version contract as the synchronous helper without
 * blocking the portable HTTP host. HEAD and tracked-path checks are independent
 * read-only Git calls, so run them concurrently with the existing 1.5s bound.
 */
export async function getWorkbenchTargetVersionAsync(
  sourceId: string,
  sourceRoot: string,
  relativePath: string,
  freshness?: WorkbenchTargetFreshnessBinding,
  contentBytes?: Buffer,
  signal?: AbortSignal
): Promise<WorkbenchTargetVersion> {
  throwIfAborted(signal)
  const root = await fsp.realpath(sourceRoot)
  const rel = relativePath.replace(/\\/g, '/').replace(/^\.\//, '')
  const fullPath = path.resolve(root, rel)
  const fromRoot = path.relative(root, fullPath)
  if (!rel || fromRoot === '..' || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot)) throw new Error('TARGET_PATH_BLOCKED')

  const [head, trackedOutput] = await Promise.all([
    optionalGitAsync(root, ['rev-parse', 'HEAD'], signal),
    optionalGitAsync(root, ['ls-files', '--error-unmatch', '--', rel], signal)
  ])
  throwIfAborted(signal)

  let exists = false
  let byteHash: string | null = null
  let sizeBytes = 0
  let mode: number | null = null
  try {
    const stat = await fsp.lstat(fullPath)
    if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('TARGET_SYMLINK_OR_NONFILE_BLOCKED')
    const bytes = contentBytes ?? await fsp.readFile(fullPath)
    throwIfAborted(signal)
    exists = true
    byteHash = createHash('sha256').update(bytes).digest('hex')
    sizeBytes = bytes.byteLength
    mode = stat.mode & 0o777
  } catch (error) {
    if (error instanceof Error && error.message === 'TARGET_SYMLINK_OR_NONFILE_BLOCKED') throw error
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    if (code !== 'ENOENT') throw error
  }
  throwIfAborted(signal)

  const sourceIdentity = createHash('sha256').update(`${sourceId}\0${root}`).digest('hex')
  const tracked = Boolean(head && trackedOutput !== undefined)
  // Keep the version payload identical to the synchronous helper. Freshness is
  // returned as provenance but remains outside the target-scoped CAS hash.
  const version = createHash('sha256').update(JSON.stringify({ sourceIdentity, path: rel, exists, byteHash, sizeBytes, mode, tracked })).digest('hex')
  return { sourceId, sourceIdentity, path: rel, exists, byteHash, sizeBytes, mode, tracked, head: head ?? null, ...(freshness ? { freshness } : {}), version }
}

export function assertWorkbenchTargetVersion(sourceId: string, sourceRoot: string, relativePath: string, expected: unknown, freshness?: WorkbenchTargetFreshnessBinding): WorkbenchTargetVersion {
  // P1 freshness is returned as immutable provenance, while compare-and-swap
  // remains scoped to this exact target rather than unrelated repository state.
  const current = getWorkbenchTargetVersion(sourceId, sourceRoot, relativePath, freshness)
  if (typeof expected !== 'string' || expected !== current.version) {
    const error = new Error('Target changed since it was read.') as Error & { code: string }
    error.code = 'TARGET_CHANGED_SINCE_READ'
    throw error
  }
  return current
}

export async function assertWorkbenchTargetVersionAsync(
  sourceId: string,
  sourceRoot: string,
  relativePath: string,
  expected: unknown,
  freshness?: WorkbenchTargetFreshnessBinding,
  signal?: AbortSignal
): Promise<WorkbenchTargetVersion> {
  const current = await getWorkbenchTargetVersionAsync(sourceId, sourceRoot, relativePath, freshness, undefined, signal)
  if (typeof expected !== 'string' || expected !== current.version) {
    const error = new Error('Target changed since it was read.') as Error & { code: string }
    error.code = 'TARGET_CHANGED_SINCE_READ'
    throw error
  }
  return current
}
