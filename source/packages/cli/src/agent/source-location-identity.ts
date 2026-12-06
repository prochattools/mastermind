import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

const REPOSITORY_MARKER = 'mastermind-source-identity.json'
const WORKTREE_MARKER = 'mastermind-worktree-identity.json'
const FOLDER_MARKER = '.mastermind-source-identity.json'
const MAX_MARKER_BYTES = 1024
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export type SourceLocationIdentity = {
  logicalRepositoryIdentityId: string
  locationIdentityId: string
  kind: 'git' | 'folder'
}

export type SourceLocationIdentitySearch = {
  paths: string[]
  complete: boolean
  entriesExamined: number
  directoriesVisited: number
}

export type SourceLocationIdentityBatchSearch = {
  pathsByIdentity: Map<string, string[]>
  complete: boolean
  entriesExamined: number
  directoriesVisited: number
}

/** Persisted identity evidence used only when a configured root has moved as a whole. */
export type ExpectedRelocatedGitWorktreeIdentity = {
  oldRoot: string
  oldSourcePath: string
  oldCommonDirectory: string
  oldGitDirectory: string
  logicalRepositoryIdentityId: string
  locationIdentityId: string
}

/** Credential-free, one-way remote fingerprint used only to flag ambiguous clones for owner review. */
export function sourceRemoteIdentityDigest(value: string): string | undefined {
  const remote = value.trim()
  if (!remote || remote.startsWith('/') || remote.startsWith('./') || remote.startsWith('../')) return undefined
  let canonical: string | undefined
  const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/.exec(remote)
  if (scp && !remote.includes('://')) {
    const repositoryPath = scp[2]!.replace(/\\/g, '/').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
    canonical = repositoryPath ? `${scp[1]!.toLowerCase()}/${repositoryPath.toLowerCase()}` : undefined
  } else {
    try {
      const parsed = new URL(remote)
      if (!['http:', 'https:', 'ssh:', 'git:'].includes(parsed.protocol)) return undefined
      const repositoryPath = parsed.pathname.replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '')
      canonical = repositoryPath ? `${parsed.host.toLowerCase()}/${repositoryPath.toLowerCase()}` : undefined
    } catch { return undefined }
  }
  return canonical ? crypto.createHash('sha256').update(canonical, 'utf8').digest('hex') : undefined
}

const IDENTITY_SEARCH_IGNORES = new Set(['.git', '.obsidian', 'node_modules', '.next', '.build', 'dist', 'build', 'coverage', '.cache', '.turbo', 'vendor', 'generated', '.pnpm-store', 'DerivedData'])

type GitDirectories = { commonDirectory: string; worktreeDirectory: string }

function safeDirectory(value: string): string {
  const absolute = path.resolve(value)
  const stat = fs.lstatSync(absolute)
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('source identity directory is unsafe')
  return fs.realpathSync(absolute)
}

function readSmallText(filePath: string): string {
  const stat = fs.lstatSync(filePath)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > 4096) throw new Error('Git metadata pointer is unsafe')
  return fs.readFileSync(filePath, 'utf8')
}

function gitDirectories(sourcePath: string): GitDirectories | undefined {
  const root = safeDirectory(sourcePath)
  const dotGit = path.join(root, '.git')
  let stat: fs.Stats
  try { stat = fs.lstatSync(dotGit) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (stat.isSymbolicLink()) throw new Error('Git metadata pointer is unsafe')
  let worktreeDirectory: string
  if (stat.isDirectory()) worktreeDirectory = safeDirectory(dotGit)
  else if (stat.isFile()) {
    const match = /^gitdir:\s*(.+)\s*$/m.exec(readSmallText(dotGit))
    if (!match) throw new Error('Git worktree pointer is malformed')
    worktreeDirectory = safeDirectory(path.resolve(root, match[1]!))
  } else throw new Error('Git metadata pointer is not a directory or file')

  let commonDirectory = worktreeDirectory
  const commonPath = path.join(worktreeDirectory, 'commondir')
  try {
    const value = readSmallText(commonPath).trim()
    if (!value || value.includes('\n') || value.includes('\r')) throw new Error('Git common-directory pointer is malformed')
    commonDirectory = safeDirectory(path.resolve(worktreeDirectory, value))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  if (commonDirectory !== worktreeDirectory && !isWithin(path.join(commonDirectory, 'worktrees'), worktreeDirectory)) {
    throw new Error('Git worktree metadata escapes its common repository directory')
  }
  return { commonDirectory, worktreeDirectory }
}

function isWithin(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function safeDirectoryBeneath(authorizedRoots: readonly string[], value: string): string {
  const absolute = path.resolve(value)
  const root = authorizedRoots.find(candidate => isWithin(candidate, absolute))
  if (!root) throw new Error('relocated Git metadata is outside its authorized root')
  let current = root
  for (const segment of path.relative(root, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    const stat = fs.lstatSync(current)
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('relocated Git metadata path is unsafe')
  }
  const real = fs.realpathSync(absolute)
  if (real !== absolute || !authorizedRoots.some(candidate => isWithin(candidate, real))) throw new Error('relocated Git metadata path is not canonical')
  return real
}

function readSmallRegularFile(filePath: string, maximumBytes: number): { bytes: Buffer; stat: fs.Stats } {
  const stat = fs.lstatSync(filePath)
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > maximumBytes) throw new Error('Git relocation metadata is unsafe')
  const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  try {
    const opened = fs.fstatSync(descriptor)
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || opened.size !== stat.size || opened.mtimeMs !== stat.mtimeMs || opened.size > maximumBytes) {
      throw new Error('Git relocation metadata changed while opening')
    }
    const bytes = fs.readFileSync(descriptor)
    const after = fs.fstatSync(descriptor)
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || bytes.length !== opened.size) {
      throw new Error('Git relocation metadata changed while reading')
    }
    return { bytes, stat: opened }
  } finally { fs.closeSync(descriptor) }
}

/**
 * Read stable identity from a linked worktree after its entire authorized root
 * moved. Git writes an absolute `.git` pointer, so that pointer and the admin
 * backlink still name the old root until the stopped-host transaction repairs
 * them. This reader accepts only the exact previously registered paths and
 * matching identity marker files mapped beneath the derived new root.
 */
export function readRelocatedGitWorktreeIdentity(
  sourcePath: string,
  expected: ExpectedRelocatedGitWorktreeIdentity,
  authorizedRoots: readonly string[]
): SourceLocationIdentity | undefined {
  const roots = authorizedRoots.map(safeDirectory)
  const source = safeDirectoryBeneath(roots, sourcePath)
  const oldRoot = path.resolve(expected.oldRoot)
  const oldSourcePath = path.resolve(expected.oldSourcePath)
  const oldCommonDirectory = path.resolve(expected.oldCommonDirectory)
  const oldGitDirectory = path.resolve(expected.oldGitDirectory)
  if (!path.isAbsolute(expected.oldRoot) || !isWithin(oldRoot, oldSourcePath)
    || !isWithin(oldRoot, oldCommonDirectory) || !isWithin(oldRoot, oldGitDirectory)
    || !isWithin(path.join(oldCommonDirectory, 'worktrees'), oldGitDirectory)) {
    throw new Error('persisted linked-worktree relocation identity is outside the moved root')
  }
  try {
    fs.lstatSync(oldRoot)
    return undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const sourceRelative = path.relative(oldRoot, oldSourcePath)
  if (sourceRelative === '..' || sourceRelative.startsWith(`..${path.sep}`) || path.isAbsolute(sourceRelative)) throw new Error('persisted worktree source path is invalid')
  const parentSegments = sourceRelative ? sourceRelative.split(path.sep).map(() => '..') : []
  const newRoot = path.resolve(source, ...parentSegments)
  if (!roots.some(root => isWithin(root, newRoot))) throw new Error('derived moved root is outside authorized roots')
  const newSourcePath = path.resolve(newRoot, sourceRelative)
  if (newSourcePath !== source) return undefined
  const newCommonDirectory = path.resolve(newRoot, path.relative(oldRoot, oldCommonDirectory))
  const newGitDirectory = path.resolve(newRoot, path.relative(oldRoot, oldGitDirectory))
  if (!isWithin(newRoot, newCommonDirectory) || !isWithin(newCommonDirectory, newGitDirectory)
    || !isWithin(path.join(newCommonDirectory, 'worktrees'), newGitDirectory)) throw new Error('derived linked-worktree metadata escapes moved root')

  const gitFile = readSmallRegularFile(path.join(source, '.git'), 4096)
  const gitFileText = gitFile.bytes.toString('utf8')
  const pointerMatch = /^gitdir: (.+)\n$/.exec(gitFileText)
  if (!pointerMatch || path.resolve(source, pointerMatch[1]!) !== oldGitDirectory) return undefined
  try {
    fs.lstatSync(oldGitDirectory)
    return undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }

  const canonicalCommon = safeDirectoryBeneath(roots, newCommonDirectory)
  const canonicalGit = safeDirectoryBeneath(roots, newGitDirectory)
  const commondirFile = readSmallRegularFile(path.join(canonicalGit, 'commondir'), 4096)
  const commondirText = commondirFile.bytes.toString('utf8')
  const commondir = commondirText.trim()
  if (!commondir || /[\r\n]/.test(commondir) || commondirText !== `${commondir}\n`
    || path.resolve(canonicalGit, commondir) !== canonicalCommon) throw new Error('moved worktree common-directory pointer does not match registered identity')
  const backlink = readSmallRegularFile(path.join(canonicalGit, 'gitdir'), 4096).bytes.toString('utf8')
  if (backlink !== `${path.join(oldSourcePath, '.git')}\n`) throw new Error('moved worktree backlink does not match its exact registered path')
  const repositoryMarker = readMarker(path.join(canonicalCommon, REPOSITORY_MARKER), 'repository')
  const worktreeMarker = readMarker(path.join(canonicalGit, WORKTREE_MARKER), 'worktree')
  if (repositoryMarker !== expected.logicalRepositoryIdentityId || worktreeMarker !== expected.locationIdentityId) {
    throw new Error('moved Git markers do not match the registered source identity')
  }
  return { logicalRepositoryIdentityId: repositoryMarker, locationIdentityId: worktreeMarker, kind: 'git' }
}

function identityKey(value: Pick<SourceLocationIdentity, 'logicalRepositoryIdentityId' | 'locationIdentityId'>): string {
  return `${value.logicalRepositoryIdentityId}\0${value.locationIdentityId}`
}

function readMarker(filePath: string, kind: 'repository' | 'worktree' | 'folder'): string | undefined {
  let stat: fs.Stats
  try { stat = fs.lstatSync(filePath) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size > MAX_MARKER_BYTES || (stat.mode & 0o077) !== 0) {
    throw new Error('source identity marker is unsafe')
  }
  const descriptor = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  let bytes: Buffer
  try {
    const opened = fs.fstatSync(descriptor)
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || opened.size !== stat.size || opened.size > MAX_MARKER_BYTES || (opened.mode & 0o077) !== 0) {
      throw new Error('source identity marker changed while opening')
    }
    bytes = fs.readFileSync(descriptor)
    const after = fs.fstatSync(descriptor)
    if (after.dev !== opened.dev || after.ino !== opened.ino || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || bytes.length !== opened.size) {
      throw new Error('source identity marker changed while reading')
    }
  } finally { fs.closeSync(descriptor) }
  const value = JSON.parse(bytes!.toString('utf8')) as Record<string, unknown>
  const expectedKeys = kind === 'worktree' ? ['schemaVersion', 'kind', 'locationIdentityId'] : ['schemaVersion', 'kind', 'logicalRepositoryIdentityId']
  if (Object.keys(value).sort().join(',') !== expectedKeys.sort().join(',') || value.schemaVersion !== 1 || value.kind !== kind) {
    throw new Error('source identity marker schema is invalid')
  }
  const identity = kind === 'worktree' ? value.locationIdentityId : value.logicalRepositoryIdentityId
  if (typeof identity !== 'string' || !UUID_V4.test(identity)) throw new Error('source identity marker value is invalid')
  return identity
}

/**
 * A repository marker can be shared by several worktrees, while each
 * worktree marker belongs to one checkout. A checkout that has the shared
 * marker but no per-worktree marker is therefore not a relocation match.
 * Treat that exact state as an unwitnessed location during discovery; malformed
 * markers and every other partial identity remain unsafe and fail closed.
 */
function isUnwitnessedGitWorktree(sourcePath: string, authorizedRoots: readonly string[]): boolean {
  try {
    const root = safeDirectory(sourcePath)
    if (!authorizedRoots.some(authorizedRoot => isWithin(authorizedRoot, root))) return false
    const git = gitDirectories(root)
    if (!git || !authorizedRoots.some(authorizedRoot =>
      isWithin(authorizedRoot, git.commonDirectory) && isWithin(authorizedRoot, git.worktreeDirectory))) return false
    const repositoryMarker = readMarker(path.join(git.commonDirectory, REPOSITORY_MARKER), 'repository')
    const worktreeMarker = readMarker(path.join(git.worktreeDirectory, WORKTREE_MARKER), 'worktree')
    return repositoryMarker !== undefined && worktreeMarker === undefined
  } catch {
    return false
  }
}

function writeMarker(filePath: string, kind: 'repository' | 'worktree' | 'folder', id: string): string {
  const record = kind === 'worktree'
    ? { schemaVersion: 1, kind, locationIdentityId: id }
    : { schemaVersion: 1, kind, logicalRepositoryIdentityId: id }
  const bytes = Buffer.from(`${JSON.stringify(record)}\n`, 'utf8')
  const parent = safeDirectory(path.dirname(filePath))
  const temporary = path.join(parent, `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID()}.tmp`)
  const descriptor = fs.openSync(temporary, 'wx', 0o600)
  try {
    fs.writeFileSync(descriptor, bytes)
    fs.fsyncSync(descriptor)
  } finally { fs.closeSync(descriptor) }
  try {
    fs.linkSync(temporary, filePath)
    const directory = fs.openSync(parent, 'r')
    try { fs.fsyncSync(directory) } finally { fs.closeSync(directory) }
    return id
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    const existing = readMarker(filePath, kind)
    if (!existing) throw new Error('source identity marker creation raced with an invalid entry')
    return existing
  } finally { fs.unlinkSync(temporary) }
}

/** Read stable identity metadata without writes. Missing markers are not inferred from Git remotes or HEAD. */
export function readSourceLocationIdentity(sourcePath: string, authorizedRoots?: readonly string[]): SourceLocationIdentity | undefined {
  const root = safeDirectory(sourcePath)
  const canonicalAuthorizedRoots = authorizedRoots?.map(safeDirectory)
  if (canonicalAuthorizedRoots && !canonicalAuthorizedRoots.some(authorizedRoot => isWithin(authorizedRoot, root))) {
    throw new Error('source identity path is outside its authorized roots')
  }
  const git = gitDirectories(root)
  if (!git) {
    const identity = readMarker(path.join(root, FOLDER_MARKER), 'folder')
    return identity ? { logicalRepositoryIdentityId: identity, locationIdentityId: identity, kind: 'folder' } : undefined
  }
  if (canonicalAuthorizedRoots && !canonicalAuthorizedRoots.some(authorizedRoot =>
    isWithin(authorizedRoot, git.commonDirectory) && isWithin(authorizedRoot, git.worktreeDirectory))) {
    throw new Error('Git identity metadata is outside its authorized roots')
  }
  const repositoryMarker = readMarker(path.join(git.commonDirectory, REPOSITORY_MARKER), 'repository')
  const worktreeMarker = readMarker(path.join(git.worktreeDirectory, WORKTREE_MARKER), 'worktree')
  if (!repositoryMarker && !worktreeMarker) return undefined
  if (!repositoryMarker || !worktreeMarker) throw new Error('source identity markers are incomplete')
  return { logicalRepositoryIdentityId: repositoryMarker, locationIdentityId: worktreeMarker, kind: 'git' }
}

/**
 * Create identity metadata only for a source whose registration has already
 * been explicitly accepted. The marker lives in Git administration metadata,
 * or in one hidden owner-managed folder file, so it does not enter indexing.
 */
export function ensureSourceLocationIdentity(sourcePath: string): SourceLocationIdentity {
  const root = safeDirectory(sourcePath)
  const git = gitDirectories(root)
  if (!git) {
    const markerPath = path.join(root, FOLDER_MARKER)
    const id = readMarker(markerPath, 'folder') ?? writeMarker(markerPath, 'folder', crypto.randomUUID())
    return { logicalRepositoryIdentityId: id, locationIdentityId: id, kind: 'folder' }
  }
  const repositoryMarkerPath = path.join(git.commonDirectory, REPOSITORY_MARKER)
  const worktreeMarkerPath = path.join(git.worktreeDirectory, WORKTREE_MARKER)
  const logicalRepositoryIdentityId = readMarker(repositoryMarkerPath, 'repository') ?? writeMarker(repositoryMarkerPath, 'repository', crypto.randomUUID())
  const locationIdentityId = readMarker(worktreeMarkerPath, 'worktree') ?? writeMarker(worktreeMarkerPath, 'worktree', crypto.randomUUID())
  return { logicalRepositoryIdentityId, locationIdentityId, kind: 'git' }
}

/** Bounded marker-only search under one canonical authorized root; never follows symlinks or reads project files. */
export function findSourceLocationIdentityMatches(
  authorizedRoot: string,
  expected: Pick<SourceLocationIdentity, 'logicalRepositoryIdentityId' | 'locationIdentityId'>,
  limits: { maxDepth?: number; maxEntries?: number; maxDirectories?: number } = {}
): SourceLocationIdentitySearch {
  const root = safeDirectory(authorizedRoot)
  const maxDepth = Math.max(0, Math.min(12, limits.maxDepth ?? 5))
  const maxEntries = Math.max(1, Math.min(20_000, limits.maxEntries ?? 20_000))
  const maxDirectories = Math.max(1, Math.min(10_000, limits.maxDirectories ?? 10_000))
  const result: SourceLocationIdentitySearch = { paths: [], complete: true, entriesExamined: 0, directoriesVisited: 0 }
  const visit = (directory: string, depth: number): void => {
    if (result.entriesExamined >= maxEntries || result.directoriesVisited >= maxDirectories) { result.complete = false; return }
    result.directoriesVisited += 1
    try {
      const identity = readSourceLocationIdentity(directory, [root])
      if (identity?.logicalRepositoryIdentityId === expected.logicalRepositoryIdentityId
        && identity.locationIdentityId === expected.locationIdentityId) result.paths.push(directory)
    } catch {
      // A shared repository marker without this checkout's location witness
      // cannot match a source. Ignore only that exact state; malformed or
      // unreadable identity metadata still makes uniqueness unprovable.
      if (!isUnwitnessedGitWorktree(directory, [root])) {
        result.complete = false
        return
      }
    }
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(directory, { withFileTypes: true }) } catch { result.complete = false; return }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    if (depth >= maxDepth) {
      if (entries.some(entry => entry.isDirectory() && !entry.isSymbolicLink() && !IDENTITY_SEARCH_IGNORES.has(entry.name))) result.complete = false
      return
    }
    for (const entry of entries) {
      result.entriesExamined += 1
      if (result.entriesExamined > maxEntries) { result.complete = false; return }
      if (entry.isSymbolicLink() || !entry.isDirectory() || IDENTITY_SEARCH_IGNORES.has(entry.name)) continue
      visit(path.join(directory, entry.name), depth + 1)
      if (!result.complete) return
    }
  }
  visit(root, 0)
  return result
}

/**
 * Search a set of already-authorized roots once for all persisted witnesses.
 * Limits are global across the roots so a large registration set cannot cause
 * one full tree scan per source. Any inaccessible root or unvisited eligible
 * subtree makes the result incomplete and therefore unsuitable for auto-move.
 */
export async function findSourceLocationIdentitiesAsync(
  authorizedRoots: readonly string[],
  expectedIdentities: readonly Pick<SourceLocationIdentity, 'logicalRepositoryIdentityId' | 'locationIdentityId'>[],
  limits: { maxDepth?: number; maxEntries?: number; maxDirectories?: number } = {},
  expectedRelocatedGitWorktrees: readonly ExpectedRelocatedGitWorktreeIdentity[] = []
): Promise<SourceLocationIdentityBatchSearch> {
  const expected = new Set(expectedIdentities.map(identityKey))
  const result: SourceLocationIdentityBatchSearch = {
    pathsByIdentity: new Map(), complete: true, entriesExamined: 0, directoriesVisited: 0
  }
  if (expected.size === 0) return result
  const maxDepth = Math.max(0, Math.min(12, limits.maxDepth ?? 8))
  const maxEntries = Math.max(1, Math.min(50_000, limits.maxEntries ?? 20_000))
  const maxDirectories = Math.max(1, Math.min(20_000, limits.maxDirectories ?? 10_000))
  const roots: string[] = []
  for (const value of [...new Set(authorizedRoots)].sort((a, b) => a.length - b.length || a.localeCompare(b))) {
    try {
      const root = safeDirectory(value)
      if (!roots.some(parent => isWithin(parent, root))) roots.push(root)
    } catch {
      result.complete = false
    }
  }
  const visit = async (directory: string, depth: number): Promise<void> => {
    if (!result.complete || result.entriesExamined >= maxEntries || result.directoriesVisited >= maxDirectories) {
      result.complete = false
      return
    }
    result.directoriesVisited += 1
    let identity: SourceLocationIdentity | undefined
    try {
      identity = readSourceLocationIdentity(directory, roots)
    } catch {
      for (const expectedWorktree of expectedRelocatedGitWorktrees) {
        try {
          identity = readRelocatedGitWorktreeIdentity(directory, expectedWorktree, roots)
          if (identity) break
        } catch {
          // Continue only to other exact persisted worktree witnesses. If none
          // matches, the normal path below marks this subtree incomplete.
        }
      }
      if (!identity && !isUnwitnessedGitWorktree(directory, roots)) {
        result.complete = false
        return
      }
    }
    try {
      if (identity) {
        const key = identityKey(identity)
        if (expected.has(key)) {
          const matches = result.pathsByIdentity.get(key) || []
          matches.push(directory)
          result.pathsByIdentity.set(key, matches)
        }
      }
    } catch { result.complete = false; return }
    let entries: fs.Dirent[]
    try {
      const handle = await fs.promises.opendir(directory)
      entries = []
      for await (const entry of handle) {
        result.entriesExamined += 1
        if (result.entriesExamined > maxEntries) { result.complete = false; return }
        entries.push(entry)
      }
    } catch {
      result.complete = false
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    const children = entries.filter(entry => entry.isDirectory() && !entry.isSymbolicLink() && !IDENTITY_SEARCH_IGNORES.has(entry.name))
    if (depth >= maxDepth) {
      if (children.length > 0) result.complete = false
      return
    }
    for (const entry of children) {
      await new Promise<void>(resolve => setImmediate(resolve))
      await visit(path.join(directory, entry.name), depth + 1)
      if (!result.complete) return
    }
  }
  for (const root of roots) {
    await visit(root, 0)
    if (!result.complete) break
  }
  return result
}
