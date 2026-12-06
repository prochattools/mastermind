import { createHash, randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import type { WorkbenchTargetFreshnessBinding } from './workbench-target-version'

export type GitIndexSnapshot = Record<string, string>
export type GitStageTransaction = {
  id: string
  sourceId: string
  sourceRoot: string
  head: string
  paths: string[]
  reviewedTargetVersions: Record<string, string>
  reviewedBlobs: Record<string, string>
  freshnessBinding?: WorkbenchTargetFreshnessBinding
  beforeIndex: GitIndexSnapshot
  stagedIndex: GitIndexSnapshot
  expiresAt: number
}

const transactions = new Map<string, GitStageTransaction>()
const TRANSACTION_TTL_MS = 30 * 60 * 1000

export function gitIndexSnapshot(sourceRoot: string, indexFile?: string): GitIndexSnapshot {
  const output = execFileSync('git', ['diff', '--cached', '--raw', '-z', '--no-renames'], {
    cwd: sourceRoot, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    env: indexFile ? { ...process.env, GIT_INDEX_FILE: indexFile } : process.env
  })
  const fields = output.split('\0').filter(Boolean)
  const result: GitIndexSnapshot = {}
  for (let index = 0; index < fields.length;) {
    const metadata = fields[index++]!
    const relativePath = fields[index++]
    if (!metadata.startsWith(':') || relativePath === undefined) throw new Error('GIT_INDEX_SNAPSHOT_INVALID')
    result[relativePath] = metadata
  }
  return Object.fromEntries(Object.entries(result).sort(([left], [right]) => left.localeCompare(right)))
}

export type AlternateGitIndex = { file: string; indexFile: string; originalHash: string; originalMode: number; originalExists: boolean }

export type GitIndexLock = { release: () => void }

export function acquireGitIndexLock(sourceRoot: string): GitIndexLock {
  const gitPath = execFileSync('git', ['rev-parse', '--git-path', 'index'], { cwd: sourceRoot, encoding: 'utf8' }).trim()
  const indexFile = path.resolve(sourceRoot, gitPath)
  const lockPath = `${indexFile}.lock`
  const mode = fs.existsSync(indexFile) ? fs.statSync(indexFile).mode & 0o777 : 0o644
  const descriptor = fs.openSync(lockPath, 'wx', mode)
  let released = false
  return {
    release: () => {
      if (released) return
      released = true
      try { fs.closeSync(descriptor) } finally { try { fs.unlinkSync(lockPath) } catch { /* remove only the lock created here */ } }
    }
  }
}

function bytesHash(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex')
}

export function prepareAlternateGitIndex(sourceRoot: string): AlternateGitIndex {
  const gitPath = execFileSync('git', ['rev-parse', '--git-path', 'index'], { cwd: sourceRoot, encoding: 'utf8' }).trim()
  const indexFile = path.resolve(sourceRoot, gitPath)
  let bytes: Buffer
  let mode = 0o644
  try {
    bytes = fs.readFileSync(indexFile)
    mode = fs.statSync(indexFile).mode & 0o777
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
    if (code !== 'ENOENT') throw error
    // Materialize a valid alternate index without ever asking Git to create or
    // replace the repository's live index as a side effect.
    const file = path.join(path.dirname(indexFile), `.mastermind-index-${randomUUID()}`)
    let head = ''
    try { head = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() } catch { /* unborn repository */ }
    execFileSync('git', head ? ['read-tree', head] : ['read-tree', '--empty'], {
      cwd: sourceRoot,
      env: { ...process.env, GIT_INDEX_FILE: file },
      stdio: 'ignore'
    })
    return { file, indexFile, originalHash: bytesHash(Buffer.alloc(0)), originalMode: mode, originalExists: false }
  }
  const file = path.join(path.dirname(indexFile), `.mastermind-index-${randomUUID()}`)
  fs.writeFileSync(file, bytes, { mode, flag: 'wx' })
  return { file, indexFile, originalHash: bytesHash(bytes), originalMode: mode, originalExists: true }
}

export function publishAlternateGitIndex(sourceRoot: string, alternate: AlternateGitIndex): void {
  const lockPath = `${alternate.indexFile}.lock`
  let descriptor: number | undefined
  let ownsLock = false
  try {
    descriptor = fs.openSync(lockPath, 'wx', alternate.originalMode)
    ownsLock = true
    if (alternate.originalExists) {
      const current = fs.readFileSync(alternate.indexFile)
      if (bytesHash(current) !== alternate.originalHash) throw new Error('INDEX_CHANGED_DURING_STAGING')
    } else if (fs.existsSync(alternate.indexFile)) {
      throw new Error('INDEX_CHANGED_DURING_STAGING')
    }
    fs.writeFileSync(descriptor, fs.readFileSync(alternate.file))
    fs.fchmodSync(descriptor, alternate.originalMode)
    fs.fsyncSync(descriptor)
    fs.closeSync(descriptor)
    descriptor = undefined
    fs.renameSync(lockPath, alternate.indexFile)
  } catch (error) {
    if (descriptor !== undefined) fs.closeSync(descriptor)
    if (ownsLock) { try { fs.unlinkSync(lockPath) } catch { /* only remove the lock we created */ } }
    throw error
  } finally {
    try { fs.unlinkSync(alternate.file) } catch { /* temporary index cleanup */ }
  }
}

export function discardAlternateGitIndex(alternate: AlternateGitIndex): void {
  try { fs.unlinkSync(alternate.file) } catch { /* temporary index cleanup */ }
}

export function createGitStageTransaction(input: Omit<GitStageTransaction, 'id' | 'expiresAt'>): GitStageTransaction {
  const now = Date.now()
  for (const [id, value] of transactions) if (value.expiresAt <= now) transactions.delete(id)
  const transaction: GitStageTransaction = { ...input, id: randomUUID(), expiresAt: now + TRANSACTION_TTL_MS }
  transactions.set(transaction.id, transaction)
  return transaction
}

export function getGitStageTransaction(id: unknown): GitStageTransaction | undefined {
  if (typeof id !== 'string') return undefined
  const transaction = transactions.get(id)
  if (!transaction || transaction.expiresAt <= Date.now()) {
    transactions.delete(id)
    return undefined
  }
  return transaction
}

export function completeGitStageTransaction(id: string): void {
  transactions.delete(id)
}

export function sameGitIndexSnapshot(left: GitIndexSnapshot, right: GitIndexSnapshot): boolean {
  const leftKeys = Object.keys(left).sort()
  const rightKeys = Object.keys(right).sort()
  return leftKeys.length === rightKeys.length && leftKeys.every((key, index) => key === rightKeys[index] && left[key] === right[key])
}
