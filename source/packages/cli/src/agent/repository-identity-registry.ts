import crypto from 'node:crypto'
import { execFile, execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { assertSourceRelocationAdmissionOpen } from './source-relocation-admission'

export const REPOSITORY_IDENTITY_REGISTRY_VERSION = 1 as const
export const REPOSITORY_IDENTITY_REGISTRY_FILENAME = 'repository-identity-registry.json' as const
const GIT = '/usr/bin/git'
const GIT_TIMEOUT_MS = 1500
const MAX_REPOSITORIES = 200
const MAX_WORKTREES_PER_REPOSITORY = 200
const MAX_WORKTREES_TOTAL = 200
const MAX_ADMIN_DIRECTORIES = 200
const MAX_GIT_OUTPUT_BYTES = 1024 * 1024
const MAX_REGISTRY_BYTES = 5 * 1024 * 1024
const MAX_REGISTRY_RECORDS = 10_000

export type RepositoryAvailability = 'AVAILABLE' | 'TEMPORARILY_UNAVAILABLE' | 'REMOVED' | 'NEW'

export type RepositoryIdentityRecord = {
  schemaVersion: typeof REPOSITORY_IDENTITY_REGISTRY_VERSION
  repositoryId: string
  canonicalGitCommonDirectory: string
  authorizedRootIds: string[]
  representativeRoot: string
  availability: RepositoryAvailability
  lastSeenAt: string
}

export type WorktreeIdentityRecord = {
  schemaVersion: typeof REPOSITORY_IDENTITY_REGISTRY_VERSION
  worktreeId: string
  repositoryId: string
  canonicalGitDirectory: string
  physicalRoot: string
  authorizedRootId: string
  isMainWorktree: boolean
  branchRef?: string
  detached: boolean
  prunable: boolean
  availability: RepositoryAvailability
  lastSeenAt: string
}

export type RepositoryIdentityRegistry = {
  schemaVersion: typeof REPOSITORY_IDENTITY_REGISTRY_VERSION
  updatedAt: string
  repositories: RepositoryIdentityRecord[]
  worktrees: WorktreeIdentityRecord[]
}

export type RepositoryIdentityObservation = {
  repositoryId: string
  commonDirectory: string
  representativeRoot: string
  authorizedRootIds: string[]
  worktrees: Array<{
    worktreeId: string
    gitDirectory: string
    physicalRoot: string
    authorizedRootId: string
    isMainWorktree: boolean
    branchRef?: string
    detached: boolean
    prunable: boolean
    available: boolean
  }>
}

export type RegistryReconciliationResult = {
  registry: RepositoryIdentityRegistry
  worktreePaths: Array<{ path: string; repositoryId: string; worktreeId: string }>
  completeWorktreeScopes: Array<{ repositoryId: string; authorizedRootIds: string[] }>
}

export type LegacyRepositoryCandidate = {
  path: string
  repoRoot?: string
}

function isAvailability(value: unknown): value is RepositoryAvailability {
  return value === 'AVAILABLE' || value === 'TEMPORARILY_UNAVAILABLE' || value === 'REMOVED' || value === 'NEW'
}

function isRepositoryRecord(value: unknown): value is RepositoryIdentityRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<RepositoryIdentityRecord>
  return record.schemaVersion === REPOSITORY_IDENTITY_REGISTRY_VERSION
    && typeof record.repositoryId === 'string'
    && typeof record.canonicalGitCommonDirectory === 'string'
    && Array.isArray(record.authorizedRootIds) && record.authorizedRootIds.every(item => typeof item === 'string')
    && typeof record.representativeRoot === 'string'
    && isAvailability(record.availability)
    && typeof record.lastSeenAt === 'string'
}

function isWorktreeRecord(value: unknown): value is WorktreeIdentityRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<WorktreeIdentityRecord>
  return record.schemaVersion === REPOSITORY_IDENTITY_REGISTRY_VERSION
    && typeof record.worktreeId === 'string'
    && typeof record.repositoryId === 'string'
    && typeof record.canonicalGitDirectory === 'string'
    && typeof record.physicalRoot === 'string'
    && typeof record.authorizedRootId === 'string'
    && typeof record.isMainWorktree === 'boolean'
    && (record.branchRef === undefined || typeof record.branchRef === 'string')
    && typeof record.detached === 'boolean'
    && typeof record.prunable === 'boolean'
    && isAvailability(record.availability)
    && typeof record.lastSeenAt === 'string'
}

function sha256(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex')
}

function canonicalExisting(value: string): string | undefined {
  try { return fs.realpathSync(value) } catch { return undefined }
}

function rootContains(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function hasSymlinkBetween(root: string, candidate: string): boolean {
  const absolute = path.resolve(candidate)
  if (!rootContains(root, absolute)) return true
  let current = root
  const relative = path.relative(root, absolute)
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    try {
      if (fs.lstatSync(current).isSymbolicLink()) return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      return true
    }
  }
  return false
}

function missingPathContained(root: string, candidate: string, lexicalRoot: string): boolean {
  const absolute = path.resolve(candidate)
  let ancestor = absolute
  while (!fs.existsSync(ancestor)) {
    const parent = path.dirname(ancestor)
    if (parent === ancestor) return false
    ancestor = parent
  }
  const realAncestor = canonicalExisting(ancestor)
  if (!realAncestor || !rootContains(root, realAncestor)) return false
  return rootContains(lexicalRoot, absolute)
}

function runGit(cwd: string, args: string[]): string | undefined {
  try {
    return execFileSync(GIT, ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      shell: false,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    }).trim()
  } catch { return undefined }
}

function runGitAsync(cwd: string, args: string[], signal?: AbortSignal): Promise<string | undefined> {
  if (signal?.aborted) return Promise.resolve(undefined)
  return new Promise(resolve => {
    let child: ReturnType<typeof execFile> | undefined
    const cleanup = (): void => signal?.removeEventListener('abort', onAbort)
    const onAbort = (): void => { try { child?.kill('SIGTERM') } catch { /* already exited */ } }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted) {
      cleanup()
      resolve(undefined)
      return
    }
    child = execFile(GIT, ['-C', cwd, ...args], {
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: MAX_GIT_OUTPUT_BYTES,
      shell: false,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    }, (error, stdout) => {
      cleanup()
      resolve(error ? undefined : String(stdout).trim())
    })
    if (signal?.aborted) onAbort()
  })
}

function resolveGitPath(cwd: string, gitPath: string | undefined): string | undefined {
  if (!gitPath) return undefined
  const resolved = path.isAbsolute(gitPath) ? gitPath : path.resolve(cwd, gitPath)
  return canonicalExisting(resolved) ?? path.resolve(resolved)
}

function parseWorktrees(output: string): { records: Array<{ path: string; branchRef?: string; detached: boolean; prunable: boolean }>; truncated: boolean } {
  const records: Array<{ path: string; branchRef?: string; detached: boolean; prunable: boolean }> = []
  let truncated = false
  let current: { path?: string; branchRef?: string; detached: boolean; prunable: boolean } | undefined
  const finish = () => {
    if (current?.path) {
      if (records.length < MAX_WORKTREES_PER_REPOSITORY) records.push({ path: current.path, ...(current.branchRef ? { branchRef: current.branchRef } : {}), detached: current.detached, prunable: current.prunable })
      else truncated = true
    }
    current = undefined
  }
  for (const line of output.split('\n')) {
    if (line.startsWith('worktree ')) {
      finish()
      current = { path: line.slice(9).trim(), detached: false, prunable: false }
    } else if (current && line.startsWith('branch ')) {
      current.branchRef = line.slice(7).trim()
    } else if (current && line === 'detached') {
      current.detached = true
    } else if (current && line.startsWith('prunable')) {
      current.prunable = true
    } else if (line === '') {
      finish()
    }
  }
  finish()
  return { records, truncated }
}

function linkedGitDirectory(commonDirectory: string, worktreePath: string): { directory?: string; truncated: boolean } {
  const adminRoot = path.join(commonDirectory, 'worktrees')
  let directory: fs.Dir
  try { directory = fs.opendirSync(adminRoot) } catch { return { truncated: false } }
  const expectedGitFile = path.resolve(worktreePath, '.git')
  let examined = 0
  try {
    for (;;) {
      const entry = directory.readSync()
      if (!entry) return { truncated: false }
      examined += 1
      if (examined > MAX_ADMIN_DIRECTORIES) return { truncated: true }
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const adminDirectory = path.join(adminRoot, entry.name)
      try {
        const pointerPath = path.join(adminDirectory, 'gitdir')
        const pointerStat = fs.lstatSync(pointerPath)
        if (!pointerStat.isFile() || pointerStat.isSymbolicLink() || pointerStat.size > 4096) continue
        const pointer = fs.readFileSync(pointerPath, 'utf8').trim()
        const pointedGitFile = path.isAbsolute(pointer) ? path.resolve(pointer) : path.resolve(adminDirectory, pointer)
        if (pointedGitFile === expectedGitFile) return { directory: canonicalExisting(adminDirectory) ?? path.resolve(adminDirectory), truncated: false }
      } catch { /* invalid or concurrently changing Git metadata is not admitted */ }
    }
  } finally {
    try { directory.closeSync() } catch { /* already closed */ }
  }
}

async function canonicalExistingAsync(value: string): Promise<string | undefined> {
  try { return await fs.promises.realpath(value) } catch { return undefined }
}

async function hasSymlinkBetweenAsync(root: string, candidate: string): Promise<boolean> {
  const absolute = path.resolve(candidate)
  if (!rootContains(root, absolute)) return true
  let current = root
  for (const segment of path.relative(root, absolute).split(path.sep).filter(Boolean)) {
    current = path.join(current, segment)
    try {
      if ((await fs.promises.lstat(current)).isSymbolicLink()) return true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
      return true
    }
  }
  return false
}

async function missingPathContainedAsync(root: string, candidate: string, lexicalRoot: string): Promise<boolean> {
  const absolute = path.resolve(candidate)
  let ancestor = absolute
  while (true) {
    try {
      await fs.promises.lstat(ancestor)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return false
      const parent = path.dirname(ancestor)
      if (parent === ancestor) return false
      ancestor = parent
    }
  }
  const realAncestor = await canonicalExistingAsync(ancestor)
  if (!realAncestor || !rootContains(root, realAncestor)) return false
  return rootContains(lexicalRoot, absolute)
}

async function resolveGitPathAsync(cwd: string, gitPath: string | undefined): Promise<string | undefined> {
  if (!gitPath) return undefined
  const resolved = path.isAbsolute(gitPath) ? gitPath : path.resolve(cwd, gitPath)
  return await canonicalExistingAsync(resolved) ?? path.resolve(resolved)
}

async function linkedGitDirectoryAsync(commonDirectory: string, worktreePath: string): Promise<{ directory?: string; truncated: boolean }> {
  const adminRoot = path.join(commonDirectory, 'worktrees')
  let directory: fs.Dir
  try { directory = await fs.promises.opendir(adminRoot) } catch { return { truncated: false } }
  const expectedGitFile = path.resolve(worktreePath, '.git')
  let examined = 0
  try {
    for await (const entry of directory) {
      examined += 1
      if (examined > MAX_ADMIN_DIRECTORIES) return { truncated: true }
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      const adminDirectory = path.join(adminRoot, entry.name)
      try {
        const pointerPath = path.join(adminDirectory, 'gitdir')
        const pointerStat = await fs.promises.lstat(pointerPath)
        if (!pointerStat.isFile() || pointerStat.isSymbolicLink() || pointerStat.size > 4096) continue
        const pointer = (await fs.promises.readFile(pointerPath, 'utf8')).trim()
        const pointedGitFile = path.isAbsolute(pointer) ? path.resolve(pointer) : path.resolve(adminDirectory, pointer)
        if (pointedGitFile === expectedGitFile) {
          return { directory: await canonicalExistingAsync(adminDirectory) ?? path.resolve(adminDirectory), truncated: false }
        }
      } catch { /* invalid or concurrently changing Git metadata is not admitted */ }
    }
    return { truncated: false }
  } catch {
    return { truncated: true }
  }
}

export function observeRepositoryIdentities(
  candidates: readonly LegacyRepositoryCandidate[],
  authorizedRoots: readonly string[]
): { observations: RepositoryIdentityObservation[]; completeWorktreeScopes: Array<{ repositoryId: string; authorizedRootIds: string[] }> } {
  const rootEntries = authorizedRoots.flatMap(input => {
    const canonical = canonicalExisting(input)
    return canonical ? [{ canonical, lexical: path.resolve(input) }] : []
  })
  const roots = Array.from(new Set(rootEntries.map(entry => entry.canonical)))
  const rootIds = new Map(roots.map(root => [root, `root:${sha256(root)}`]))
  const observations: RepositoryIdentityObservation[] = []
  const completeWorktreeScopes: Array<{ repositoryId: string; authorizedRootIds: string[] }> = []
  const visited = new Set<string>()
  let totalWorktrees = 0

  for (const candidate of candidates.slice(0, MAX_REPOSITORIES)) {
    if (totalWorktrees >= MAX_WORKTREES_TOTAL) break
    const candidatePath = path.resolve(candidate.path)
    const lexicalCandidateRoot = rootEntries.find(entry => rootContains(entry.lexical, candidatePath) && !hasSymlinkBetween(entry.lexical, candidatePath))
    if (!lexicalCandidateRoot) continue
    const candidateRoot = canonicalExisting(candidate.path)
    if (!candidateRoot || !roots.some(root => rootContains(root, candidateRoot))) continue
    const commonOutput = runGit(candidateRoot, ['rev-parse', '--git-common-dir'])
    const repoRootOutput = runGit(candidateRoot, ['rev-parse', '--show-toplevel'])
    const commonDirectory = resolveGitPath(candidateRoot, commonOutput)
    const repoRoot = repoRootOutput ? canonicalExisting(repoRootOutput) : undefined
    if (!commonDirectory || !repoRoot || !roots.some(root => rootContains(root, repoRoot))) continue

    const repositoryId = `repo:${sha256(commonDirectory)}`
    if (visited.has(repositoryId)) continue
    visited.add(repositoryId)

    const authorizedRootIds = new Set(roots.filter(root => rootContains(root, candidateRoot)).map(root => rootIds.get(root)!))
    const worktreeOutput = runGit(candidateRoot, ['worktree', 'list', '--porcelain'])
    if (worktreeOutput === undefined) continue
    const parsedWorktrees = parseWorktrees(worktreeOutput)
    const worktreeRecords = parsedWorktrees.records
    const worktrees: RepositoryIdentityObservation['worktrees'] = []
    let repositoryScanComplete = !parsedWorktrees.truncated

    for (const record of worktreeRecords) {
      if (totalWorktrees >= MAX_WORKTREES_TOTAL) { repositoryScanComplete = false; break }
      const listedPath = path.isAbsolute(record.path) ? path.resolve(record.path) : path.resolve(candidateRoot, record.path)
      const lexicalRoot = rootEntries.find(entry => rootContains(entry.lexical, listedPath) && !hasSymlinkBetween(entry.lexical, listedPath))
        ?? rootEntries.find(entry => rootContains(entry.canonical, listedPath) && !hasSymlinkBetween(entry.canonical, listedPath))
      if (!lexicalRoot) continue
      const realPath = canonicalExisting(listedPath)
      const physicalRoot = realPath ?? listedPath
      const authorizedRoot = realPath
        ? roots.find(root => rootContains(root, physicalRoot))
        : missingPathContained(lexicalRoot.canonical, listedPath, rootContains(lexicalRoot.lexical, listedPath) ? lexicalRoot.lexical : lexicalRoot.canonical) ? lexicalRoot.canonical : undefined
      if (!authorizedRoot) continue

      const linkedMetadata = realPath ? { directory: undefined, truncated: false } : linkedGitDirectory(commonDirectory, listedPath)
      if (linkedMetadata.truncated) repositoryScanComplete = false
      const gitDirectory = realPath
        ? resolveGitPath(realPath, runGit(realPath, ['rev-parse', '--git-dir']))
        : linkedMetadata.directory ?? path.join(commonDirectory, 'worktrees-unresolved', sha256(listedPath))
      if (!gitDirectory) { repositoryScanComplete = false; continue }

      const canonicalGitDirectory = canonicalExisting(gitDirectory) ?? path.resolve(gitDirectory)
      const isMainWorktree = path.resolve(canonicalGitDirectory) === path.resolve(commonDirectory)
      const authorizedRootId = rootIds.get(authorizedRoot)
      if (!authorizedRootId) continue
      authorizedRootIds.add(authorizedRootId)
      let available = false
      try { available = Boolean(realPath && fs.statSync(realPath).isDirectory() && !record.prunable) } catch { /* raced with removal; remain unavailable */ }
      worktrees.push({
        worktreeId: `worktree:${sha256(canonicalGitDirectory)}`,
        gitDirectory: canonicalGitDirectory,
        physicalRoot,
        authorizedRootId,
        isMainWorktree,
        ...(record.branchRef ? { branchRef: record.branchRef } : {}),
        detached: record.detached,
        prunable: record.prunable,
        available
      })
      totalWorktrees += 1
    }

    observations.push({ repositoryId, commonDirectory, representativeRoot: candidateRoot, authorizedRootIds: [...authorizedRootIds].sort(), worktrees })
    if (repositoryScanComplete && worktreeRecords.length < MAX_WORKTREES_PER_REPOSITORY) {
      completeWorktreeScopes.push({ repositoryId, authorizedRootIds: [...rootIds.values()] })
    }
  }

  return { observations, completeWorktreeScopes }
}

/** Async counterpart for background scans so Git and filesystem checks do not block HTTP ingress. */
export async function observeRepositoryIdentitiesAsync(
  candidates: readonly LegacyRepositoryCandidate[],
  authorizedRoots: readonly string[],
  signal?: AbortSignal
): Promise<{ observations: RepositoryIdentityObservation[]; completeWorktreeScopes: Array<{ repositoryId: string; authorizedRootIds: string[] }> }> {
  const yieldToHost = (): Promise<void> => new Promise(resolve => setImmediate(resolve))
  const rootEntries: Array<{ canonical: string; lexical: string }> = []
  for (const input of authorizedRoots) {
    if (signal?.aborted) return { observations: [], completeWorktreeScopes: [] }
    const canonical = await canonicalExistingAsync(input)
    if (signal?.aborted) return { observations: [], completeWorktreeScopes: [] }
    if (canonical) rootEntries.push({ canonical, lexical: path.resolve(input) })
  }
  const roots = Array.from(new Set(rootEntries.map(entry => entry.canonical)))
  const rootIds = new Map(roots.map(root => [root, `root:${sha256(root)}`]))
  const observations: RepositoryIdentityObservation[] = []
  const completeWorktreeScopes: Array<{ repositoryId: string; authorizedRootIds: string[] }> = []
  const visited = new Set<string>()
  let totalWorktrees = 0

  for (const candidate of candidates.slice(0, MAX_REPOSITORIES)) {
    await yieldToHost()
    if (signal?.aborted) break
    if (totalWorktrees >= MAX_WORKTREES_TOTAL) break
    const candidatePath = path.resolve(candidate.path)
    let lexicalCandidateRoot: typeof rootEntries[number] | undefined
    for (const entry of rootEntries) {
      if (rootContains(entry.lexical, candidatePath) && !await hasSymlinkBetweenAsync(entry.lexical, candidatePath)) {
        lexicalCandidateRoot = entry
        break
      }
      if (signal?.aborted) break
    }
    if (signal?.aborted) break
    if (!lexicalCandidateRoot) continue
    const candidateRoot = await canonicalExistingAsync(candidate.path)
    if (signal?.aborted) break
    if (!candidateRoot || !roots.some(root => rootContains(root, candidateRoot))) continue
    const [commonOutput, repoRootOutput] = await Promise.all([
      runGitAsync(candidateRoot, ['rev-parse', '--git-common-dir'], signal),
      runGitAsync(candidateRoot, ['rev-parse', '--show-toplevel'], signal)
    ])
    if (signal?.aborted) break
    const [commonDirectory, repoRoot] = await Promise.all([
      resolveGitPathAsync(candidateRoot, commonOutput),
      repoRootOutput ? canonicalExistingAsync(repoRootOutput) : undefined
    ])
    if (signal?.aborted) break
    if (!commonDirectory || !repoRoot || !roots.some(root => rootContains(root, repoRoot))) continue

    const repositoryId = `repo:${sha256(commonDirectory)}`
    if (visited.has(repositoryId)) continue
    visited.add(repositoryId)

    const authorizedRootIds = new Set(roots.filter(root => rootContains(root, candidateRoot)).map(root => rootIds.get(root)!))
    const worktreeOutput = await runGitAsync(candidateRoot, ['worktree', 'list', '--porcelain'], signal)
    if (signal?.aborted) break
    if (worktreeOutput === undefined) continue
    const parsedWorktrees = parseWorktrees(worktreeOutput)
    const worktrees: RepositoryIdentityObservation['worktrees'] = []
    let repositoryScanComplete = !parsedWorktrees.truncated

    for (const record of parsedWorktrees.records) {
      await yieldToHost()
      if (signal?.aborted) { repositoryScanComplete = false; break }
      if (totalWorktrees >= MAX_WORKTREES_TOTAL) { repositoryScanComplete = false; break }
      const listedPath = path.isAbsolute(record.path) ? path.resolve(record.path) : path.resolve(candidateRoot, record.path)
      let lexicalRoot: typeof rootEntries[number] | undefined
      for (const entry of rootEntries) {
        if (rootContains(entry.lexical, listedPath) && !await hasSymlinkBetweenAsync(entry.lexical, listedPath)) {
          lexicalRoot = entry
          break
        }
        if (signal?.aborted) break
      }
      if (signal?.aborted) { repositoryScanComplete = false; break }
      if (!lexicalRoot) {
        for (const entry of rootEntries) {
          if (rootContains(entry.canonical, listedPath) && !await hasSymlinkBetweenAsync(entry.canonical, listedPath)) {
            lexicalRoot = entry
            break
          }
          if (signal?.aborted) break
        }
      }
      if (signal?.aborted) { repositoryScanComplete = false; break }
      if (!lexicalRoot) continue
      const realPath = await canonicalExistingAsync(listedPath)
      if (signal?.aborted) { repositoryScanComplete = false; break }
      const physicalRoot = realPath ?? listedPath
      const authorizedRoot = realPath
        ? roots.find(root => rootContains(root, physicalRoot))
        : await missingPathContainedAsync(
            lexicalRoot.canonical,
            listedPath,
            rootContains(lexicalRoot.lexical, listedPath) ? lexicalRoot.lexical : lexicalRoot.canonical
          ) ? lexicalRoot.canonical : undefined
      if (signal?.aborted) { repositoryScanComplete = false; break }
      if (!authorizedRoot) continue

      const linkedMetadata = realPath ? { directory: undefined, truncated: false } : await linkedGitDirectoryAsync(commonDirectory, listedPath)
      if (linkedMetadata.truncated) repositoryScanComplete = false
      const gitDirectory = realPath
        ? await resolveGitPathAsync(realPath, await runGitAsync(realPath, ['rev-parse', '--git-dir'], signal))
        : linkedMetadata.directory ?? path.join(commonDirectory, 'worktrees-unresolved', sha256(listedPath))
      if (signal?.aborted) { repositoryScanComplete = false; break }
      if (!gitDirectory) { repositoryScanComplete = false; continue }

      const canonicalGitDirectory = await canonicalExistingAsync(gitDirectory) ?? path.resolve(gitDirectory)
      if (signal?.aborted) { repositoryScanComplete = false; break }
      const isMainWorktree = path.resolve(canonicalGitDirectory) === path.resolve(commonDirectory)
      const authorizedRootId = rootIds.get(authorizedRoot)
      if (!authorizedRootId) continue
      authorizedRootIds.add(authorizedRootId)
      let available = false
      try { available = Boolean(realPath && (await fs.promises.stat(realPath)).isDirectory() && !record.prunable) } catch { /* raced with removal; remain unavailable */ }
      if (signal?.aborted) { repositoryScanComplete = false; break }
      worktrees.push({
        worktreeId: `worktree:${sha256(canonicalGitDirectory)}`,
        gitDirectory: canonicalGitDirectory,
        physicalRoot,
        authorizedRootId,
        isMainWorktree,
        ...(record.branchRef ? { branchRef: record.branchRef } : {}),
        detached: record.detached,
        prunable: record.prunable,
        available
      })
      totalWorktrees += 1
    }

    observations.push({ repositoryId, commonDirectory, representativeRoot: candidateRoot, authorizedRootIds: [...authorizedRootIds].sort(), worktrees })
    if (repositoryScanComplete && parsedWorktrees.records.length < MAX_WORKTREES_PER_REPOSITORY) {
      completeWorktreeScopes.push({ repositoryId, authorizedRootIds: [...rootIds.values()] })
    }
  }

  return { observations, completeWorktreeScopes }
}

export function reconcileRepositoryIdentityRegistry(
  previous: RepositoryIdentityRegistry,
  observations: readonly RepositoryIdentityObservation[],
  completeWorktreeScopes: readonly { repositoryId: string; authorizedRootIds: readonly string[] }[],
  now = new Date().toISOString()
): RegistryReconciliationResult {
  const repositories = new Map(previous.repositories.map(record => [record.repositoryId, record]))
  const worktrees = new Map(previous.worktrees.map(record => [record.worktreeId, record]))
  const seenRepositories = new Set<string>()
  const seenWorktrees = new Set<string>()
  const worktreePaths: RegistryReconciliationResult['worktreePaths'] = []

  for (const observation of observations) {
    seenRepositories.add(observation.repositoryId)
    const previousRepository = repositories.get(observation.repositoryId)
    repositories.set(observation.repositoryId, {
      schemaVersion: REPOSITORY_IDENTITY_REGISTRY_VERSION,
      repositoryId: observation.repositoryId,
      canonicalGitCommonDirectory: observation.commonDirectory,
      authorizedRootIds: Array.from(new Set([...(previousRepository?.authorizedRootIds ?? []), ...observation.authorizedRootIds])).sort(),
      representativeRoot: observation.representativeRoot,
      availability: previousRepository ? 'AVAILABLE' : 'NEW',
      lastSeenAt: now
    })
    for (const observationWorktree of observation.worktrees) {
      seenWorktrees.add(observationWorktree.worktreeId)
      const previousWorktree = worktrees.get(observationWorktree.worktreeId)
      const record: WorktreeIdentityRecord = {
        schemaVersion: REPOSITORY_IDENTITY_REGISTRY_VERSION,
        worktreeId: observationWorktree.worktreeId,
        repositoryId: observation.repositoryId,
        canonicalGitDirectory: observationWorktree.gitDirectory,
        physicalRoot: observationWorktree.physicalRoot,
        authorizedRootId: observationWorktree.authorizedRootId,
        isMainWorktree: observationWorktree.isMainWorktree,
        ...(observationWorktree.branchRef ? { branchRef: observationWorktree.branchRef } : {}),
        detached: observationWorktree.detached,
        prunable: observationWorktree.prunable,
        availability: !observationWorktree.available ? 'TEMPORARILY_UNAVAILABLE' : previousWorktree ? 'AVAILABLE' : 'NEW',
        lastSeenAt: now
      }
      worktrees.set(record.worktreeId, record)
      if (observationWorktree.available) worktreePaths.push({ path: observationWorktree.physicalRoot, repositoryId: observation.repositoryId, worktreeId: record.worktreeId })
    }
  }

  const completedScopes = new Map(completeWorktreeScopes.map(scope => [scope.repositoryId, new Set(scope.authorizedRootIds)]))
  for (const [repositoryId, record] of repositories) {
    if (seenRepositories.has(repositoryId)) continue
    repositories.set(repositoryId, { ...record, availability: 'TEMPORARILY_UNAVAILABLE' })
  }
  for (const [worktreeId, record] of worktrees) {
    if (seenWorktrees.has(worktreeId)) continue
    const scannedRoots = completedScopes.get(record.repositoryId)
    const wasInCompletedScope = Boolean(scannedRoots?.has(record.authorizedRootId))
    worktrees.set(worktreeId, { ...record, availability: wasInCompletedScope ? 'REMOVED' : 'TEMPORARILY_UNAVAILABLE' })
  }

  const registry: RepositoryIdentityRegistry = {
    schemaVersion: REPOSITORY_IDENTITY_REGISTRY_VERSION,
    updatedAt: now,
    repositories: [...repositories.values()].sort((a, b) => a.repositoryId.localeCompare(b.repositoryId)),
    worktrees: [...worktrees.values()].sort((a, b) => a.worktreeId.localeCompare(b.worktreeId))
  }
  return { registry, worktreePaths, completeWorktreeScopes: completeWorktreeScopes.map(scope => ({ repositoryId: scope.repositoryId, authorizedRootIds: [...scope.authorizedRootIds] })) }
}

export function readRepositoryIdentityRegistry(filePath: string): RepositoryIdentityRegistry {
  try {
    const fileStat = fs.lstatSync(filePath)
    if (!fileStat.isFile() || fileStat.isSymbolicLink()) throw new Error('Repository identity registry must be a regular non-symlink file')
    if (fileStat.size > MAX_REGISTRY_BYTES) throw new Error('Repository identity registry exceeds the read limit')
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<RepositoryIdentityRegistry>
    if (parsed.schemaVersion !== REPOSITORY_IDENTITY_REGISTRY_VERSION
      || typeof parsed.updatedAt !== 'string'
      || !Array.isArray(parsed.repositories) || parsed.repositories.length > MAX_REGISTRY_RECORDS || !parsed.repositories.every(isRepositoryRecord)
      || !Array.isArray(parsed.worktrees) || parsed.worktrees.length > MAX_REGISTRY_RECORDS || !parsed.worktrees.every(isWorktreeRecord)) {
      throw new Error('Unsupported repository identity registry schema')
    }
    return parsed as RepositoryIdentityRegistry
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schemaVersion: REPOSITORY_IDENTITY_REGISTRY_VERSION, updatedAt: new Date(0).toISOString(), repositories: [], worktrees: [] }
    throw error
  }
}

export function writeRepositoryIdentityRegistry(filePath: string, registry: RepositoryIdentityRegistry): void {
  assertSourceRelocationAdmissionOpen(path.dirname(filePath))
  if (registry.repositories.length > MAX_REGISTRY_RECORDS || registry.worktrees.length > MAX_REGISTRY_RECORDS) {
    throw new Error('Repository identity registry exceeds the record limit')
  }
  const directory = path.dirname(filePath)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const directoryStat = fs.lstatSync(directory)
  if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error('Repository identity registry directory must be a regular directory')
  fs.chmodSync(directory, 0o700)
  try {
    const existing = fs.lstatSync(filePath)
    if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('Repository identity registry must be a regular non-symlink file')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const encoded = JSON.stringify(registry, null, 2)
  if (Buffer.byteLength(encoded, 'utf8') > MAX_REGISTRY_BYTES) throw new Error('Repository identity registry exceeds the write limit')
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporaryPath, encoded, { encoding: 'utf8', mode: 0o600 })
    fs.chmodSync(temporaryPath, 0o600)
    fs.renameSync(temporaryPath, filePath)
    fs.chmodSync(filePath, 0o600)
  } catch (error) {
    try { fs.unlinkSync(temporaryPath) } catch { /* best-effort temporary cleanup */ }
    throw error
  }
}
