import fs from 'fs'
import path from 'path'
import crypto from 'crypto'
import { execFile, execFileSync } from 'child_process'
import { promisify } from 'node:util'
import { getConfigPath, getConfigDir, expandTilde } from '../utils/paths'
import { createSourceIdentityResolver, type Workspace, type KnowledgeSource, type ActiveSourcesMode, type WriteMode, type DiscoveredRepository, type SourceDiscoverySettings, type SourceDiscoveryTelemetry } from '@mastermind/shared'
import { getIndexRecord, upsertIndexState, type SourceFreshnessState, type SourceIndexStatus } from './index-state'
import { INDEX_SCAN_EXCLUSION_VERSION, INDEX_SCAN_POLICY_VERSION, INDEX_SCHEMA_VERSION, indexScanPolicyIdentityForDepth, normalizeSourceIndexScanMaxDepth, type IndexScanFailureCode } from './index-scan-policy'
import { observeRepositoryIdentities, observeRepositoryIdentitiesAsync, readRepositoryIdentityRegistry, reconcileRepositoryIdentityRegistry, REPOSITORY_IDENTITY_REGISTRY_FILENAME, writeRepositoryIdentityRegistry, type RepositoryIdentityObservation } from './repository-identity-registry'
import { assertSourceRelocationAdmissionOpen } from './source-relocation-admission'
import { allowsAutomaticStartupWork } from './host-startup-policy'
import { sourceRemoteIdentityDigest } from './source-location-identity'

export const DEFAULT_AUTO_INDEX_ENABLED = false
export const DEFAULT_AUTO_INDEX_INTERVAL_MINUTES = 5
export const MIN_AUTO_INDEX_INTERVAL_MINUTES = 1
export const MAX_AUTO_INDEX_INTERVAL_MINUTES = 60
export const DEFAULT_REPO_DISCOVERY_INTERVAL_MINUTES = 30
export const MIN_REPO_DISCOVERY_INTERVAL_MINUTES = 10
export const MAX_REPO_DISCOVERY_INTERVAL_MINUTES = 60
export const DEFAULT_REPO_DISCOVERY_IGNORE_PATTERNS = ['.git', '.obsidian', 'node_modules', '.next', '.build', 'dist', 'build', 'coverage', '.cache', '.turbo', 'vendor', 'generated', '.pnpm-store', 'DerivedData']
export const DEFAULT_REPO_DISCOVERY_TRUST_MODE = 'git_non_symlink' as const
export const MAX_REPO_DISCOVERY_DEPTH = 5
export const MAX_REPO_DISCOVERY_RESULTS = 200
export const MAX_REPO_DISCOVERY_ENTRIES_PER_DIRECTORY = 1000
const GIT_METADATA_TIMEOUT_MS = 1500
const GIT_METADATA_CACHE_TTL_MS = 5 * 60_000
const execFileAsync = promisify(execFile)

const gitMetadataCache = new Map<string, { data: Partial<KnowledgeSource>; expiresAt: number }>()
const sourceIdentityResolver = createSourceIdentityResolver()

export function resolveConfiguredSourceId(sourceId: string, sources: readonly KnowledgeSource[] = getSourcesSafe({ refreshGitMetadata: false, includeIndexState: false })): string {
  const identities = sources.map(source => ({ id: source.id, label: source.label, ...(source.branchName ? { branch: source.branchName } : {}) }))
  const resolution = sourceIdentityResolver(sourceId, identities)
  if (resolution.status === 'ambiguous') throw new Error(`Ambiguous sourceId: ${sourceId}`)
  if (resolution.status === 'unknown') throw new Error(`Source not found: ${sourceId}`)

  const canonical = sources.find(source => source.id === resolution.identity.id)
  if (canonical) return canonical.id
  if (resolution.status === 'alias') {
    const legacy = sources.find(source => source.id === resolution.legacy.id)
    if (legacy) return legacy.id
  }
  throw new Error(`Source not found: ${sourceId}`)
}

export function clearGitMetadataCache(sourcePath?: string): void {
  if (sourcePath) {
    const expanded = expandTilde(sourcePath)
    gitMetadataCache.delete(expanded)
  } else {
    gitMetadataCache.clear()
  }
}

export function normalizeAutoIndexIntervalMinutes(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return DEFAULT_AUTO_INDEX_INTERVAL_MINUTES
  return Math.min(MAX_AUTO_INDEX_INTERVAL_MINUTES, Math.max(MIN_AUTO_INDEX_INTERVAL_MINUTES, Math.round(numeric)))
}

export type SourceHydrationOptions = {
  refreshGitMetadata?: boolean
  /** Avoid derived index/Git metadata when a caller only needs source roots. */
  includeIndexState?: boolean
  /** Use the persisted index result without synchronously rechecking its Git binding. */
  verifyCurrentBinding?: boolean
  /** Prevent read-only active-source reconciliation from rewriting config. */
  persist?: boolean
}

/** Persisted source/index projection for read-only listings and scheduling hints. */
export const PERSISTED_SOURCE_PROJECTION_OPTIONS: SourceHydrationOptions = {
  refreshGitMetadata: false,
  verifyCurrentBinding: false
}

export function withSourceDefaults(source: KnowledgeSource, options: SourceHydrationOptions = {}): KnowledgeSource {
  const withDefaults = {
    ...source,
    indexScanMaxDepth: normalizeSourceIndexScanMaxDepth(source.indexScanMaxDepth),
    autoIndexEnabled: typeof source.autoIndexEnabled === 'boolean' ? source.autoIndexEnabled : DEFAULT_AUTO_INDEX_ENABLED,
    autoIndexIntervalMinutes: normalizeAutoIndexIntervalMinutes(source.autoIndexIntervalMinutes)
  }
  // includeIndexState:false callers only need source roots; running Git
  // metadata for every source there costs 3 execFileSync calls per source
  // (≈6s cold for 222 sources) and is what exceeded the read deadline.
  return options.refreshGitMetadata === false || options.includeIndexState === false
    ? withDefaults
    : withSourceGitMetadata(withDefaults)
}

export interface AgentConfig {
  userId: string
  deviceId: string
  deviceToken: string
  apiBaseUrl: string
  vaultPath?: string
  inboxSourceId?: string
  sources?: KnowledgeSource[]
  activeSourceIds?: string[]
  activeSourcesMode?: ActiveSourcesMode
  writeMode?: WriteMode
  localPort?: number
  sourceDiscovery?: SourceDiscoverySettings
  autoCommitSourceIds?: string[]
  controlledN8nWorkflowGrants?: unknown
  mode: 'read_create_append'
  allowedExtensions: string[]
  ignorePatterns: string[]
  workspaces?: Workspace[]
  autoIndexDefaultMigratedAt?: string
}

export function loadConfig(): AgentConfig | null {
  assertSourceRelocationAdmissionOpen()
  const configPath = getConfigPath()
  if (!fs.existsSync(configPath)) {
    return null
  }

  try {
    const content = fs.readFileSync(configPath, 'utf-8')
    const config = JSON.parse(content) as AgentConfig

    // One-time migration: disable auto-index for existing sources (prevent surprise background reindexing)
    // Only run if not already migrated (check for marker: autoIndexDefaultMigratedAt)
    if (allowsAutomaticStartupWork(process.env) && config.sources && !config.autoIndexDefaultMigratedAt) {
      let changed = false
      config.sources = config.sources.map(source => {
        if (source.autoIndexEnabled === true) {
          changed = true
          return { ...source, autoIndexEnabled: false }
        }
        return source
      })
      if (changed) {
        console.log('[Config] One-time migration: disabling auto-index for existing sources')
        config.autoIndexDefaultMigratedAt = new Date().toISOString()
        saveConfig(config)
      } else if (config.sources.length > 0) {
        // Mark migration as done even if no changes (avoid repeated checks)
        config.autoIndexDefaultMigratedAt = new Date().toISOString()
        saveConfig(config)
      }
    }

    return config
  } catch (err) {
    return null
  }
}

const MAX_READINESS_CONFIG_BYTES = 16 * 1024 * 1024

/**
 * Read only the configured source count for lightweight control-plane probes.
 * This deliberately avoids source hydration, path checks, Git metadata, index
 * state, and loadConfig's one-time migration/write behavior.
 */
export function getConfiguredSourceCountForReadiness(): number {
  const configPath = getConfigPath()
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(configPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('Mastermind config must be a regular non-symlink file')
  if (stat.size > MAX_READINESS_CONFIG_BYTES) throw new Error('Mastermind config exceeds the readiness size limit')

  const parsed: unknown = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Mastermind config must be a JSON object')
  const config = parsed as { sources?: unknown; vaultPath?: unknown }
  if (config.sources !== undefined) {
    if (!Array.isArray(config.sources)) throw new Error('Mastermind config sources must be an array')
    return config.sources.length
  }
  return typeof config.vaultPath === 'string' && config.vaultPath.length > 0 ? 1 : 0
}

export function saveConfig(config: AgentConfig): void {
  assertSourceRelocationAdmissionOpen()
  const configPath = getConfigPath()
  const dir = path.dirname(configPath)

  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true })
  }

  fs.writeFileSync(configPath, JSON.stringify(config, null, 2))
}

function ensureSources(config: AgentConfig, options: SourceHydrationOptions = {}): KnowledgeSource[] {
  if (config.sources !== undefined) {
    return config.sources.map(source => withSourceDefaults(source, options))
  }

  if (config.vaultPath) {
    return [
      withSourceDefaults({
        id: 'vault',
        label: 'Vault',
        path: config.vaultPath,
        enabled: true
      }, options)
    ]
  }

  return []
}

function persistSources(config: AgentConfig, sources: KnowledgeSource[]): void {
  config.sources = sources.map(source => withSourceDefaults(source))
  saveConfig(config)
}

function persistConfig(config: AgentConfig): void {
  saveConfig(config)
}

function getAllConfiguredSources(config: AgentConfig, options: SourceHydrationOptions = {}): KnowledgeSource[] {
  return ensureSources(config, options).map(source => ({
    ...source,
    path: expandTilde(source.path)
  }))
}

/**
 * Cheap fail-closed source availability check used by execution selection.
 * This deliberately does not inspect Git or index state; callers that need
 * those observations must use the bounded source/index health paths.
 */
export function isSourcePathAvailable(sourcePath: string): boolean {
  try {
    return fs.statSync(expandTilde(sourcePath)).isDirectory()
  } catch {
    return false
  }
}

function runGit(sourcePath: string, args: string[]): string | undefined {
  try {
    return execFileSync('git', ['-C', sourcePath, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: GIT_METADATA_TIMEOUT_MS
    }).trim()
  } catch {
    return undefined
  }
}

export type SourceIndexBinding = {
  sourceRevision?: string
  sourceBranchName?: string
  sourcePathIdentity?: string
  sourceWorktreeIdentity?: string
  indexPolicyVersion: string
  indexExclusionVersion: string
  indexPolicyIdentity: string
  indexSchemaVersion: string
}

function hashSourceIdentity(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 32)
}

const WORKTREE_NOISE_DIRECTORIES = new Set([
  '.git', '.obsidian', 'node_modules', '.next', '.build', 'dist', 'build', 'coverage',
  '.cache', '.turbo', 'vendor', 'generated', '.pnpm-store', 'DerivedData'
])

function meaningfulWorktreePath(value: string): boolean {
  const normalized = value.replace(/\\/g, '/').replace(/^\"|\"$/g, '')
  if (!normalized || normalized === '.') return false
  if (normalized.split('/').some(part => WORKTREE_NOISE_DIRECTORIES.has(part))) return false
  if (normalized.endsWith('.lock') || normalized.endsWith('~')) return false
  return true
}

function meaningfulWorktreeIdentity(canonicalPath: string, revision: string | undefined, branch: string | undefined, status: string | undefined): string | undefined {
  if (status === undefined) return undefined
  const entries = status
    .split('\0')
    .filter(entry => entry && !entry.startsWith('#'))
    .flatMap(entry => {
      const tabIndex = entry.indexOf('\t')
      return tabIndex >= 0 ? entry.slice(tabIndex + 1).split('\0') : [entry.startsWith('? ') ? entry.slice(2) : entry.slice(3)]
    })
    .map(item => item.trim())
    .filter(meaningfulWorktreePath)
    .sort()
  const signatures = entries.map(item => {
    const renameParts = item.split(' -> ')
    const candidate = renameParts[renameParts.length - 1] || item
    try {
      const stat = fs.statSync(path.join(canonicalPath, candidate))
      return `${item}:${stat.size}:${stat.mtimeMs}:${stat.mode}`
    } catch {
      return `${item}:missing`
    }
  })
  return hashSourceIdentity(`${canonicalPath}\n${revision || ''}\n${branch || ''}\n${signatures.join('\n')}`)
}

/** Bind an index to the canonical source path, Git HEAD/worktree state, and scan policy. */
export function getSourceIndexBinding(sourceId: string): SourceIndexBinding | undefined {
  // Do not cache this binding: readiness projection must observe a Git HEAD,
  // branch, or meaningful worktree change immediately. The caller already
  // requests one source at a time, so this avoids the stale-Ready window that
  // a process-wide TTL cache creates without reintroducing an N-source sweep.
  const config = loadConfig()
  // Binding one source must not hydrate Git metadata for every configured
  // source. This function is used by readiness projection and startup
  // reconciliation, where an N-source metadata sweep can starve native IPC.
  const source = config
    ? getAllConfiguredSources(config, { refreshGitMetadata: false }).find(item => item.id === sourceId)
    : undefined
  if (!source) return undefined
  let canonicalPath = expandTilde(source.path)
  try { canonicalPath = fs.realpathSync(canonicalPath) } catch { /* the scanner will report the precise I/O failure */ }
  const sourceRevision = runGit(source.path, ['rev-parse', 'HEAD'])
  const sourceBranchName = runGit(source.path, ['branch', '--show-current']) || (sourceRevision ? `detached:${sourceRevision}` : undefined)
  const worktreeStatus = runGit(source.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const binding: SourceIndexBinding = {
    sourceRevision,
    sourceBranchName,
    sourcePathIdentity: hashSourceIdentity(canonicalPath),
    sourceWorktreeIdentity: meaningfulWorktreeIdentity(canonicalPath, sourceRevision, sourceBranchName, worktreeStatus),
    indexPolicyVersion: INDEX_SCAN_POLICY_VERSION,
    indexExclusionVersion: INDEX_SCAN_EXCLUSION_VERSION,
    indexPolicyIdentity: indexScanPolicyIdentityForDepth(source.indexScanMaxDepth),
    indexSchemaVersion: INDEX_SCHEMA_VERSION
  }
  return binding
}

/**
 * Async variant of getSourceIndexBinding for use in background sweeps.
 * Uses non-blocking execFileAsync for all git calls so the event loop
 * remains free to handle ingress requests during N-source reconciliation.
 */
export async function getSourceIndexBindingAsync(sourceId: string): Promise<SourceIndexBinding | undefined> {
  const config = loadConfig()
  const source = config
    ? getAllConfiguredSources(config, { refreshGitMetadata: false }).find(item => item.id === sourceId)
    : undefined
  if (!source) return undefined
  let canonicalPath = expandTilde(source.path)
  try { canonicalPath = fs.realpathSync(canonicalPath) } catch { /* the scanner will report the precise I/O failure */ }
  const sourceRevision = await runGitAsync(source.path, ['rev-parse', 'HEAD'])
  const sourceBranchName = (await runGitAsync(source.path, ['branch', '--show-current'])) || (sourceRevision ? `detached:${sourceRevision}` : undefined)
  const worktreeStatus = await runGitAsync(source.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])
  const binding: SourceIndexBinding = {
    sourceRevision,
    sourceBranchName,
    sourcePathIdentity: hashSourceIdentity(canonicalPath),
    sourceWorktreeIdentity: meaningfulWorktreeIdentity(canonicalPath, sourceRevision, sourceBranchName, worktreeStatus),
    indexPolicyVersion: INDEX_SCAN_POLICY_VERSION,
    indexExclusionVersion: INDEX_SCAN_EXCLUSION_VERSION,
    indexPolicyIdentity: indexScanPolicyIdentityForDepth(source.indexScanMaxDepth),
    indexSchemaVersion: INDEX_SCHEMA_VERSION
  }
  return binding
}

function resolveGitPath(sourcePath: string, gitPath: string | undefined): string | undefined {
  if (!gitPath) return undefined
  const resolved = path.isAbsolute(gitPath) ? gitPath : path.resolve(sourcePath, gitPath)
  try {
    return fs.realpathSync(resolved)
  } catch {
    return path.resolve(resolved)
  }
}

function hashRepoGroupId(commonDir: string): string {
  return `git:${crypto.createHash('sha1').update(commonDir).digest('hex').slice(0, 16)}`
}

function remoteIdentityDigests(remoteOutput: string | undefined): string[] | undefined {
  const digests = [...new Set((remoteOutput || '').split('\n').map(line => {
    const match = /^\S+\s+(\S+)\s+\((?:fetch|push)\)$/.exec(line.trim())
    return match ? sourceRemoteIdentityDigest(match[1]!) : undefined
  }).filter((value): value is string => Boolean(value)))].sort()
  return digests.length ? digests : undefined
}

function getGitSourceMetadata(sourcePath: string): Pick<KnowledgeSource, 'repoGroupId' | 'remoteIdentityDigests' | 'repoRoot' | 'branchName' | 'availableBranches' | 'isGitWorktree'> {
  const expanded = expandTilde(sourcePath)
  if (!expanded) return {}

  const now = Date.now()
  const cached = gitMetadataCache.get(expanded)
  if (cached && now < cached.expiresAt) {
    return cached.data
  }

  // Stale-while-revalidate: return cached data immediately and refresh in the
  // background. Prevents a synchronous git-subprocess cascade from blocking the
  // Node.js event loop whenever the 5-minute TTL lapses during normal operation.
  // Cold start (no cache entry) still runs synchronously — once per process
  // lifetime per source path.
  if (cached) {
    getGitSourceMetadataAsync(sourcePath).catch(() => {})
    return cached.data
  }

  if (!fs.existsSync(expanded)) return {}
  try {
    if (!fs.statSync(expanded).isDirectory()) return {}
  } catch {
    return {}
  }

  const insideWorkTree = runGit(expanded, ['rev-parse', '--is-inside-work-tree'])
  if (insideWorkTree !== 'true') {
    gitMetadataCache.set(expanded, { data: {}, expiresAt: now + GIT_METADATA_CACHE_TTL_MS })
    return {}
  }

  const gitDir = resolveGitPath(expanded, runGit(expanded, ['rev-parse', '--git-dir']))
  const commonDir = resolveGitPath(expanded, runGit(expanded, ['rev-parse', '--git-common-dir']))
  const repoRoot = resolveGitPath(expanded, runGit(expanded, ['rev-parse', '--show-toplevel']))
  if (!commonDir || !repoRoot) {
    gitMetadataCache.set(expanded, { data: {}, expiresAt: now + GIT_METADATA_CACHE_TTL_MS })
    return {}
  }

  const branchName = runGit(expanded, ['branch', '--show-current']) || runGit(expanded, ['rev-parse', '--short', 'HEAD'])
  const branchesOutput = runGit(expanded, ['branch', '--format=%(refname:short)'])
  const remotesOutput = runGit(expanded, ['remote', '-v'])
  const availableBranches = branchesOutput
    ? Array.from(new Set(branchesOutput.split('\n').map(item => item.trim()).filter(Boolean))).slice(0, 200)
    : undefined
  const remoteDigests = remoteIdentityDigests(remotesOutput)

  const result = {
    repoGroupId: hashRepoGroupId(commonDir),
    ...(remoteDigests ? { remoteIdentityDigests: remoteDigests } : {}),
    repoRoot,
    ...(branchName ? { branchName } : {}),
    ...(availableBranches && availableBranches.length > 0 ? { availableBranches } : {}),
    isGitWorktree: Boolean(gitDir && path.resolve(gitDir) !== path.resolve(commonDir))
  }

  gitMetadataCache.set(expanded, { data: result, expiresAt: now + GIT_METADATA_CACHE_TTL_MS })
  return result
}

async function runGitAsync(sourcePath: string, args: string[]): Promise<string | undefined> {
  try {
    const result = await execFileAsync('git', ['-C', sourcePath, ...args], {
      encoding: 'utf8',
      timeout: GIT_METADATA_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      shell: false,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    })
    return String(result.stdout).trim()
  } catch {
    return undefined
  }
}

async function getGitSourceMetadataAsync(sourcePath: string): Promise<Pick<KnowledgeSource, 'repoGroupId' | 'remoteIdentityDigests' | 'repoRoot' | 'branchName' | 'availableBranches' | 'isGitWorktree'>> {
  const expanded = expandTilde(sourcePath)
  if (!expanded) return {}
  const now = Date.now()
  const cached = gitMetadataCache.get(expanded)
  if (cached && now < cached.expiresAt) return cached.data
  try {
    if (!(await fs.promises.stat(expanded)).isDirectory()) return {}
  } catch {
    return {}
  }

  if (await runGitAsync(expanded, ['rev-parse', '--is-inside-work-tree']) !== 'true') {
    gitMetadataCache.set(expanded, { data: {}, expiresAt: now + GIT_METADATA_CACHE_TTL_MS })
    return {}
  }
  const [gitDirOutput, commonDirOutput, repoRootOutput] = await Promise.all([
    runGitAsync(expanded, ['rev-parse', '--git-dir']),
    runGitAsync(expanded, ['rev-parse', '--git-common-dir']),
    runGitAsync(expanded, ['rev-parse', '--show-toplevel'])
  ])
  const gitDir = resolveGitPath(expanded, gitDirOutput)
  const commonDir = resolveGitPath(expanded, commonDirOutput)
  const repoRoot = resolveGitPath(expanded, repoRootOutput)
  if (!commonDir || !repoRoot) {
    gitMetadataCache.set(expanded, { data: {}, expiresAt: now + GIT_METADATA_CACHE_TTL_MS })
    return {}
  }
  const [branchOutput, branchesOutput, remotesOutput] = await Promise.all([
    runGitAsync(expanded, ['branch', '--show-current']),
    runGitAsync(expanded, ['branch', '--format=%(refname:short)']),
    runGitAsync(expanded, ['remote', '-v'])
  ])
  const branchName = branchOutput || await runGitAsync(expanded, ['rev-parse', '--short', 'HEAD'])
  const availableBranches = branchesOutput
    ? Array.from(new Set(branchesOutput.split('\n').map(item => item.trim()).filter(Boolean))).slice(0, 200)
    : undefined
  const remoteDigests = remoteIdentityDigests(remotesOutput)
  const result = {
    repoGroupId: hashRepoGroupId(commonDir),
    ...(remoteDigests ? { remoteIdentityDigests: remoteDigests } : {}),
    repoRoot,
    ...(branchName ? { branchName } : {}),
    ...(availableBranches && availableBranches.length > 0 ? { availableBranches } : {}),
    isGitWorktree: Boolean(gitDir && path.resolve(gitDir) !== path.resolve(commonDir))
  }
  gitMetadataCache.set(expanded, { data: result, expiresAt: now + GIT_METADATA_CACHE_TTL_MS })
  return result
}

function withSourceGitMetadata(source: KnowledgeSource): KnowledgeSource {
  return {
    ...source,
    ...getGitSourceMetadata(source.path)
  }
}

function sourceGroupIdsForSelection(sources: KnowledgeSource[], selectedIds: string[]): Set<string> {
  const selected = new Set(selectedIds)
  const selectedGroupIds = new Set<string>()
  for (const source of sources) {
    if (!selected.has(source.id)) continue
    if (source.repoGroupId) selectedGroupIds.add(source.repoGroupId)
  }
  return selectedGroupIds
}

function expandSourceIdsToBranchGroups(sources: KnowledgeSource[], selectedIds: string[]): string[] {
  const selected = new Set(selectedIds)
  const selectedGroupIds = sourceGroupIdsForSelection(sources, selectedIds)
  const expanded: string[] = []
  for (const source of sources) {
    if (selected.has(source.id) || (source.repoGroupId && selectedGroupIds.has(source.repoGroupId))) {
      expanded.push(source.id)
    }
  }
  return Array.from(new Set(expanded))
}

function getRepoGroupSourceIds(sources: KnowledgeSource[], sourceId: string): string[] {
  const source = sources.find(item => item.id === sourceId)
  if (!source) return []
  if (!source.repoGroupId) return [source.id]
  return sources.filter(item => item.repoGroupId === source.repoGroupId).map(item => item.id)
}

function getSourceIndexStatus(source: KnowledgeSource, options: { verifyCurrentBinding?: boolean } = {}): {
  indexed?: boolean
  indexStatus: SourceIndexStatus
  indexedFileCount?: number
  indexProgressCompleted?: number
  indexProgressTotal?: number
  lastIndexedAt?: string
  discoveredAt?: string
  queuedAt?: string
  indexingAt?: string
  readyAt?: string
  indexError?: string
  indexFailureCode?: IndexScanFailureCode
  sourceRevision?: string
  observedRevision?: string
  sourceBranchName?: string
  observedBranchName?: string
  sourcePathIdentity?: string
  sourceWorktreeIdentity?: string
  observedWorktreeIdentity?: string
  indexPolicyVersion?: string
  indexExclusionVersion?: string
  indexPolicyIdentity?: string
  indexSchemaVersion?: string
  indexGeneration?: string
  freshnessState?: SourceFreshnessState
  refreshReason?: string
  changedPathCount?: number
  lastRefreshFailureAt?: string
  retryCount?: number
  retryAfterAt?: string
} {
  const record = getIndexRecord(source.id)
  if (source.enabled === false) {
    return {
      indexed: false,
      indexStatus: 'disabled',
      indexedFileCount: record?.indexedFileCount,
      lastIndexedAt: record?.lastIndexedAt,
      indexError: record?.indexError,
      indexFailureCode: record?.indexFailureCode
    }
  }
  if (record) {
    if (record.indexStatus === 'disabled') {
      return {
        indexed: false,
        indexStatus: 'pending',
        indexedFileCount: 0,
        indexError: undefined,
        sourceRevision: undefined
      }
    }
    const policyBindingMissing = record.indexPolicyVersion !== INDEX_SCAN_POLICY_VERSION
      || record.indexExclusionVersion !== INDEX_SCAN_EXCLUSION_VERSION
      || record.indexPolicyIdentity !== indexScanPolicyIdentityForDepth(source.indexScanMaxDepth)
      || record.indexSchemaVersion !== INDEX_SCHEMA_VERSION
      || !record.sourcePathIdentity
    if (record.indexStatus === 'ready') {
      if (!record.lastIndexedAt) {
        return {
          ...record,
          indexed: false,
          indexStatus: 'pending',
          indexError: 'Index completion timestamp is missing; rebuild the source index.'
        }
      }

      // Source-list projections need the persisted indexing result, not a live
      // Git observation for every registered source. Keep that projection
      // explicit: freshness-sensitive actions still use the default strict
      // path below, while listings report the last successful index as
      // unverified until getSourceHealth or a selected-source check runs.
      if (options.verifyCurrentBinding === false) {
        if (source.availabilityStatus === 'stale') {
          return {
            ...record,
            indexed: false,
            indexStatus: 'pending',
            freshnessState: 'stale',
            indexFailureCode: 'RECONCILIATION_REQUIRED',
            indexError: source.availabilityReason || 'Source availability changed; automatic refresh is scheduled.'
          }
        }
        return { ...record, indexed: true, indexStatus: 'ready', freshnessState: 'unverified' }
      }

      const currentBinding = getSourceIndexBinding(source.id)
      const currentRevision = currentBinding?.sourceRevision
      const looksLikeGitSource = Boolean(currentRevision || source.repoRoot || source.branchName || source.isGitWorktree)
      if (looksLikeGitSource && !currentRevision) {
        return {
          ...record,
          indexed: false,
          indexStatus: 'pending',
          indexFailureCode: 'FAILED_IO',
          indexError: 'Unable to verify source HEAD; rebuild after Git becomes available.'
        }
      }
      if (currentRevision && !record.sourceRevision) {
        return {
          ...record,
          indexed: false,
          indexStatus: 'pending',
          indexFailureCode: 'RECONCILIATION_REQUIRED',
          indexError: 'Indexed source revision is missing; rebuild the source index.'
        }
      }
      const observedFields = {
        ...(currentRevision ? { observedRevision: currentRevision } : {}),
        ...(currentBinding?.sourceBranchName ? { observedBranchName: currentBinding.sourceBranchName } : {}),
        ...(currentBinding?.sourceWorktreeIdentity ? { observedWorktreeIdentity: currentBinding.sourceWorktreeIdentity } : {})
      }
      if (source.availabilityStatus === 'stale') {
        return {
          ...record,
          ...observedFields,
          indexed: false,
          indexStatus: 'pending',
          freshnessState: 'stale',
          indexFailureCode: 'RECONCILIATION_REQUIRED',
          indexError: source.availabilityReason || 'Source availability changed; automatic refresh is scheduled.'
        }
      }
      if (currentBinding?.sourcePathIdentity && record.sourcePathIdentity !== currentBinding.sourcePathIdentity) {
        return {
          ...record,
          ...observedFields,
          indexed: false,
          indexStatus: 'pending',
          freshnessState: 'stale',
          indexFailureCode: 'RECONCILIATION_REQUIRED',
          indexError: 'Canonical source path changed after the last completed index.'
        }
      }
      if (record.sourceRevision && currentRevision && record.sourceRevision !== currentRevision) {
        return {
          ...record,
          ...observedFields,
          indexed: false,
          indexStatus: 'pending',
          freshnessState: 'stale',
          indexFailureCode: 'RECONCILIATION_REQUIRED',
          indexError: 'Source HEAD changed after the last completed index.'
        }
      }
      if (currentBinding?.sourceWorktreeIdentity && record.sourceWorktreeIdentity !== currentBinding.sourceWorktreeIdentity) {
        return {
          ...record,
          ...observedFields,
          indexed: false,
          indexStatus: 'pending',
          freshnessState: 'stale',
          indexFailureCode: 'RECONCILIATION_REQUIRED',
          indexError: 'Source worktree changed after the last completed index.'
        }
      }
      return { ...record, ...observedFields, freshnessState: record.freshnessState || 'ready' }
    }
    if (policyBindingMissing && record.indexStatus !== 'indexing') {
      return {
        ...record,
        indexed: false,
        indexStatus: 'pending',
        freshnessState: 'stale',
        indexFailureCode: 'STALE_POLICY',
        indexError: 'Index policy changed; automatic source reconciliation is scheduled.'
      }
    }
    return {
      ...record,
      freshnessState: record.freshnessState || (record.indexStatus === 'indexing' ? 'refreshing' : record.indexStatus === 'pending' ? 'preparing' : record.indexStatus === 'failed' ? 'needs_attention' : 'discovered')
    }
  }
  return {
    indexed: false,
    indexStatus: 'unknown'
  }
}

export function withSourceIndexState(source: KnowledgeSource, options: { verifyCurrentBinding?: boolean } = {}): KnowledgeSource & {
  indexed?: boolean
  indexStatus: SourceIndexStatus
  indexedFileCount?: number
  indexProgressCompleted?: number
  indexProgressTotal?: number
  lastIndexedAt?: string
  discoveredAt?: string
  queuedAt?: string
  indexingAt?: string
  readyAt?: string
  indexError?: string
  indexFailureCode?: IndexScanFailureCode
  sourceRevision?: string
  sourcePathIdentity?: string
  sourceWorktreeIdentity?: string
  indexPolicyVersion?: string
  indexExclusionVersion?: string
  indexPolicyIdentity?: string
  indexSchemaVersion?: string
  indexGeneration?: string
  freshnessState?: SourceFreshnessState
  refreshReason?: string
  changedPathCount?: number
  lastRefreshFailureAt?: string
  retryCount?: number
  retryAfterAt?: string
  availabilityStatus: NonNullable<KnowledgeSource['availabilityStatus']>
  availabilityReason?: string
} {
  const indexState = getSourceIndexStatus(source, options)
  const availability = getSourceAvailability(source, indexState)
  return { ...source, ...indexState, ...availability }
}

export function getSourceAvailability(
  source: KnowledgeSource,
  indexState: ReturnType<typeof getSourceIndexStatus> = getSourceIndexStatus(source)
): { availabilityStatus: NonNullable<KnowledgeSource['availabilityStatus']>; availabilityReason?: string } {
  if (source.availabilityStatus === 'unavailable' || source.availabilityStatus === 'removed') {
    return { availabilityStatus: source.availabilityStatus, ...(source.availabilityReason ? { availabilityReason: source.availabilityReason } : {}) }
  }
  if (source.enabled === false) return { availabilityStatus: 'unavailable', availabilityReason: 'Source is disabled.' }
  if (!isSourcePathAvailable(source.path)) return { availabilityStatus: 'unavailable', availabilityReason: 'Source path is unavailable.' }
  if (source.availabilityStatus === 'stale' && !(indexState.indexStatus === 'ready' && indexState.indexed === true)) {
    return { availabilityStatus: 'stale', availabilityReason: source.availabilityReason || 'Source was not present in the latest authoritative discovery scan.' }
  }
  if (indexState.indexStatus === 'failed') return { availabilityStatus: 'needs_attention', availabilityReason: indexState.indexError || 'Source preparation failed.' }
  if (indexState.freshnessState === 'unverified') {
    return { availabilityStatus: 'ready', availabilityReason: 'Index completion is known; current source freshness was not checked in this listing.' }
  }
  if (indexState.freshnessState === 'stale') return { availabilityStatus: 'stale', availabilityReason: indexState.indexError || 'Source changed; automatic refresh is scheduled.' }
  if (indexState.freshnessState === 'refreshing') return { availabilityStatus: 'preparing', availabilityReason: 'Source index is refreshing.' }
  if (indexState.indexStatus === 'ready' && indexState.indexed === true) return { availabilityStatus: 'ready' }
  if (indexState.indexStatus === 'pending' || indexState.indexStatus === 'indexing') return { availabilityStatus: 'preparing' }
  return { availabilityStatus: 'discovered', availabilityReason: 'Source is registered and awaiting preparation.' }
}

export function getSourceIndexState(sourceId: string): ReturnType<typeof getSourceIndexStatus> | null {
  const config = loadConfig() ?? ({} as AgentConfig)
  const configured = getAllConfiguredSources(config, { refreshGitMetadata: false })
  const exactSource = configured.find(item => item.id === sourceId)
  if (exactSource) {
    try {
      // Search passes an already-resolved configured ID. Preserve canonical
      // identity rules, but avoid hydrating Git metadata for every other source
      // just to inspect this source's index state.
      if (resolveConfiguredSourceId(sourceId, configured) === sourceId) {
        return getSourceIndexStatus(withSourceDefaults(exactSource))
      }
    } catch {
      // Fall through to the metadata-hydrated resolver so aliases and
      // ambiguity keep their established behavior.
    }
  }

  const sources = getAllConfiguredSources(config)
  let resolvedSourceId: string
  try {
    resolvedSourceId = resolveConfiguredSourceId(sourceId, sources)
  } catch {
    return null
  }
  const source = sources.find(item => item.id === resolvedSourceId)
  if (!source) return null
  return getSourceIndexStatus(source)
}

export function reconcileActiveSources(config: AgentConfig, options: SourceHydrationOptions = {}): { mode: ActiveSourcesMode; activeSourceIds: string[]; sources: KnowledgeSource[] } {
  const allSources = getAllConfiguredSources(config, options)
  const enabledSources = allSources.filter(source => source.enabled && isSourcePathAvailable(source.path))
  const enabledIds = new Set(enabledSources.map(source => source.id))
  const currentMode = config.activeSourcesMode || 'all'
  const currentActiveIds = Array.from(new Set((config.activeSourceIds || [])
    .filter(id => typeof id === 'string' && id.length > 0)
    .map(id => {
      try { return resolveConfiguredSourceId(id, allSources) } catch { return undefined }
    })
    .filter((id): id is string => Boolean(id))))
  const filteredActiveIds = currentActiveIds.filter(id => enabledIds.has(id))

  let nextMode: ActiveSourcesMode = currentMode
  let nextActiveIds: string[] = []

  if (enabledSources.length === 0) {
    nextMode = 'all'
    nextActiveIds = []
  } else if (currentMode === 'all') {
    nextActiveIds = enabledSources.map(source => source.id)
  } else if (currentMode === 'single') {
    nextActiveIds = filteredActiveIds.slice(0, 1)
    if (nextActiveIds.length === 0) {
      nextActiveIds = [enabledSources[0].id]
    }
    nextActiveIds = expandSourceIdsToBranchGroups(enabledSources, nextActiveIds)
    if (nextActiveIds.length > 1) {
      nextMode = 'multi'
    }
  } else {
    nextActiveIds = expandSourceIdsToBranchGroups(enabledSources, filteredActiveIds)
    if (nextActiveIds.length === 0) {
      nextMode = 'all'
      nextActiveIds = enabledSources.map(source => source.id)
    }
  }

  config.activeSourcesMode = nextMode
  config.activeSourceIds = nextActiveIds
  if (options.persist !== false) persistConfig(config)

  const activeIds = new Set(nextActiveIds)
  const hydrated = allSources.map(source => ({
    ...(options.includeIndexState === false ? source : withSourceIndexState(source, { verifyCurrentBinding: options.verifyCurrentBinding })),
    active: source.enabled && isSourcePathAvailable(source.path) && activeIds.has(source.id)
  } as KnowledgeSource & { active?: boolean }))
  return { mode: nextMode, activeSourceIds: nextActiveIds, sources: hydrated }
}

export function generateSourceIdFromPath(sourcePath: string): string {
  return path.basename(sourcePath).toLowerCase().replace(/[^a-z0-9-]/g, '-')
}

/** Stable ID for sources admitted by bounded automatic discovery.
 * Existing manually assigned IDs are always preferred during reconciliation.
 */
export function generateDiscoveredSourceId(sourcePath: string): string {
  const canonical = canonicalConfiguredSourcePath(sourcePath)
  // Use directory name as source ID for discovered repositories
  // This ensures consistent, human-readable IDs across discovery runs
  return path.basename(canonical)
}

function normalizeDiscoveryIntervalMinutes(value: unknown): number {
  const numeric = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numeric)) return DEFAULT_REPO_DISCOVERY_INTERVAL_MINUTES
  return Math.min(MAX_REPO_DISCOVERY_INTERVAL_MINUTES, Math.max(MIN_REPO_DISCOVERY_INTERVAL_MINUTES, Math.round(numeric)))
}

function normalizeDiscoveryPatterns(value: unknown): string[] {
  if (!Array.isArray(value)) return [...DEFAULT_REPO_DISCOVERY_IGNORE_PATTERNS]
  return Array.from(new Set(value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => item.trim()).slice(0, 50)))
}

function normalizeDiscoveryNamingPattern(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string' || value.length > 200) throw new Error('Invalid discovery namingPattern')
  try { new RegExp(value) } catch { throw new Error('Invalid discovery namingPattern') }
  return value
}

function canonicalDiscoveryDirectory(input: string, label: string, requireExisting = true): string {
  const expanded = expandTilde(input.trim())
  if (!expanded || expanded.includes('\0')) throw new Error(`Invalid discovery ${label}`)
  try {
    const stat = fs.lstatSync(expanded)
    if (stat.isSymbolicLink()) throw new Error(`Discovery ${label} must not be a symlink`)
    if (!stat.isDirectory()) throw new Error(`Discovery ${label} is not a directory`)
    fs.accessSync(expanded, fs.constants.R_OK)
    return fs.realpathSync(expanded)
  } catch (error) {
    if (!requireExisting && error && typeof error === 'object' && 'code' in error && (error as NodeJS.ErrnoException).code === 'ENOENT') return path.resolve(expanded)
    throw error
  }
}

function isWithinDirectory(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

function canonicalConfiguredSourcePath(sourcePath: string): string {
  const expanded = expandTilde(sourcePath)
  try { return fs.realpathSync(expanded) } catch { return path.resolve(expanded) }
}

function normalizeDiscoveryAllowedRoots(value: unknown, fallbackRoot?: string, requireExisting = false): string[] {
  const raw = Array.isArray(value) ? value : (fallbackRoot ? [fallbackRoot] : [])
  return Array.from(new Set(raw.filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => canonicalDiscoveryDirectory(item, 'allowed root', requireExisting)))).slice(0, 20)
}

function matchesDiscoveryPattern(value: string, pattern: string): boolean {
  const normalizedValue = value.split(path.sep).join('/')
  const normalizedPattern = pattern.replace(/\\/g, '/').replace(/\/\*\*?$/, '').replace(/^\.\//, '')
  const regex = new RegExp(`^${normalizedPattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.')}$`)
  return regex.test(normalizedValue) || regex.test(path.basename(normalizedValue))
}

function isIgnoredDiscoveryPath(root: string, candidate: string, patterns: string[]): boolean {
  const relative = path.relative(root, candidate)
  return relative.split(path.sep).some(segment => patterns.some(pattern => matchesDiscoveryPattern(segment, pattern))) || patterns.some(pattern => matchesDiscoveryPattern(relative, pattern))
}

function prettifyRepoLabel(name: string): string {
  return name
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\b\w/g, char => char.toUpperCase()) || name
}

export function getSourceDiscoverySettings(): SourceDiscoverySettings {
  const config = loadConfig()
  const configuredRoot = config?.sourceDiscovery?.rootPath
  const configuredRoots = Array.from(new Set([
    ...(Array.isArray(config?.sourceDiscovery?.rootPaths) ? config!.sourceDiscovery!.rootPaths! : []),
    ...(configuredRoot ? [configuredRoot] : [])
  ].filter((item): item is string => typeof item === 'string' && item.trim().length > 0).map(item => canonicalDiscoveryDirectory(item, 'root', false))))
  const allowedRoots = normalizeDiscoveryAllowedRoots(config?.sourceDiscovery?.allowedRoots, configuredRoots[0], false)
  return {
    rootPath: configuredRoots[0],
    ...(configuredRoots.length > 1 ? { rootPaths: configuredRoots } : {}),
    ...(allowedRoots.length ? { allowedRoots } : {}),
    ignorePatterns: normalizeDiscoveryPatterns(config?.sourceDiscovery?.ignorePatterns),
    ...(normalizeDiscoveryNamingPattern(config?.sourceDiscovery?.namingPattern) ? { namingPattern: normalizeDiscoveryNamingPattern(config?.sourceDiscovery?.namingPattern) } : {}),
    trustMode: DEFAULT_REPO_DISCOVERY_TRUST_MODE,
    intervalMinutes: normalizeDiscoveryIntervalMinutes(config?.sourceDiscovery?.intervalMinutes),
    lastScannedAt: config?.sourceDiscovery?.lastScannedAt
  }
}

export function setSourceDiscoverySettings(settings: { rootPath?: string; rootPaths?: string[]; allowedRoots?: string[]; ignorePatterns?: string[]; namingPattern?: string; intervalMinutes?: number; lastScannedAt?: string; allowMissingRoots?: boolean }): SourceDiscoverySettings {
  const config = loadConfig()
  if (!config) throw new Error('Please run: buildflow init')
  const current = getSourceDiscoverySettings()
  const explicitRoots = settings.rootPaths !== undefined
    ? settings.rootPaths
    : settings.rootPath !== undefined
      ? [settings.rootPath]
      : (current.rootPaths ?? (current.rootPath ? [current.rootPath] : []))
  const rootPaths = Array.from(new Set(explicitRoots.filter(item => typeof item === 'string' && item.trim().length > 0).map(item => canonicalDiscoveryDirectory(item, 'root', settings.allowMissingRoots === true ? false : true)))).slice(0, 20)
  const rootPath = rootPaths[0]
  const requestedRootReplacesAllowlist = settings.rootPath !== undefined || settings.rootPaths !== undefined
  const allowedRootInput = settings.allowedRoots !== undefined
    ? settings.allowedRoots
    : (requestedRootReplacesAllowlist ? rootPaths : current.allowedRoots)
  const allowedRoots = normalizeDiscoveryAllowedRoots(allowedRootInput, rootPath, settings.allowMissingRoots === true ? false : true)
  if (rootPaths.some(root => !allowedRoots.some(allowedRoot => isWithinDirectory(root, allowedRoot)))) throw new Error('Discovery root must be within an allowed root')
  config.sourceDiscovery = {
    ...(rootPath ? { rootPath } : {}),
    ...(rootPaths.length > 1 ? { rootPaths } : {}),
    ...(allowedRoots.length ? { allowedRoots } : {}),
    ignorePatterns: normalizeDiscoveryPatterns(settings.ignorePatterns ?? current.ignorePatterns),
    ...(normalizeDiscoveryNamingPattern(settings.namingPattern ?? current.namingPattern) ? { namingPattern: normalizeDiscoveryNamingPattern(settings.namingPattern ?? current.namingPattern) } : {}),
    trustMode: DEFAULT_REPO_DISCOVERY_TRUST_MODE,
    intervalMinutes: normalizeDiscoveryIntervalMinutes(settings.intervalMinutes ?? current.intervalMinutes),
    ...(settings.lastScannedAt || current.lastScannedAt ? { lastScannedAt: settings.lastScannedAt ?? current.lastScannedAt } : {})
  }
  saveConfig(config)
  return getSourceDiscoverySettings()
}

export type RepositoryDiscoveryResult = {
  settings: SourceDiscoverySettings
  repositories: DiscoveredRepository[]
  telemetry: SourceDiscoveryTelemetry
  identityObservations?: RepositoryIdentityObservation[]
  completeWorktreeScopes?: Array<{ repositoryId: string; authorizedRootIds: string[] }>
}

export function discoverRepositories(rootPathInput?: string): RepositoryDiscoveryResult {
  const settings = rootPathInput ? setSourceDiscoverySettings({ rootPath: rootPathInput }) : getSourceDiscoverySettings()
  const rootPaths = rootPathInput ? [expandTilde(settings.rootPath || rootPathInput)] : (settings.rootPaths ?? (settings.rootPath ? [settings.rootPath] : []))
  if (rootPaths.length === 0) return { settings, repositories: [], telemetry: { entriesExamined: 0, maxDepth: 0, resultsEmitted: 0, terminationReason: 'completed', worktreesDiscovered: 0 } }
  const allowedRoots = settings.allowedRoots ?? rootPaths
  if (rootPaths.some(rootPath => !allowedRoots.some(allowedRoot => isWithinDirectory(rootPath, allowedRoot)))) throw new Error('Discovery root is outside the allowed roots')
  const configured = getSourcesSafe({ refreshGitMetadata: false })
  const configuredByPath = new Map(configured.map(source => [canonicalConfiguredSourcePath(source.path), source]))
  const repositories: DiscoveredRepository[] = []
  const seen = new Set<string>()
  const namingPattern = settings.namingPattern ? new RegExp(settings.namingPattern) : undefined
  let entriesExamined = 0
  let maxDepth = 0
  let terminationReason: SourceDiscoveryTelemetry['terminationReason'] = 'completed'

  const isSubmodule = (current: string): boolean => Boolean(runGit(current, ['rev-parse', '--show-superproject-working-tree']))

  const emitRepository = (resolved: string): void => {
    if (seen.has(resolved) || repositories.length >= MAX_REPO_DISCOVERY_RESULTS || isSubmodule(resolved)) return
    const existing = configuredByPath.get(resolved)
    const gitMetadata = getGitSourceMetadata(resolved)
    if (!gitMetadata.repoGroupId) return
    if (namingPattern && !namingPattern.test(path.basename(resolved))) return
    seen.add(resolved)
    const relativePath = path.relative(rootPaths.find(root => isWithinDirectory(resolved, root)) || resolved, resolved) || path.basename(resolved)
    const [account = 'Root'] = relativePath.split(path.sep)
    repositories.push({
      path: resolved,
      label: prettifyRepoLabel(path.basename(resolved)),
      id: existing?.id ?? generateDiscoveredSourceId(resolved),
      account,
      relativePath,
      ...gitMetadata,
      alreadyAdded: !!existing,
      sourceId: existing?.id,
      ...(existing ? { enabled: existing.enabled } : {}),
      trustStatus: 'trusted'
    })
  }

  const walk = (current: string, depth: number) => {
    if (depth > MAX_REPO_DISCOVERY_DEPTH || repositories.length >= MAX_REPO_DISCOVERY_RESULTS) return
    maxDepth = Math.max(maxDepth, depth)
    const scanRoot = rootPaths.find(root => isWithinDirectory(current, root)) || rootPaths[0]
    if (isIgnoredDiscoveryPath(scanRoot, current, settings.ignorePatterns ?? DEFAULT_REPO_DISCOVERY_IGNORE_PATTERNS)) return
    let entries: fs.Dirent[] = []
    try {
      const directory = fs.opendirSync(current)
      for (;;) {
        const entry = directory.readSync()
        if (!entry) break
        entriesExamined += 1
        entries.push(entry)
        if (entries.length > MAX_REPO_DISCOVERY_ENTRIES_PER_DIRECTORY) {
          terminationReason = 'entries_limit'
          break
        }
      }
      directory.closeSync()
      entries.sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    let gitEntry: fs.Dirent | undefined
    try {
      const gitStat = fs.lstatSync(path.join(current, '.git'))
      if (gitStat.isDirectory() || gitStat.isFile()) gitEntry = { name: '.git', isDirectory: () => gitStat.isDirectory(), isFile: () => gitStat.isFile(), isSymbolicLink: () => false } as fs.Dirent
    } catch { /* not a repository */ }
    if (gitEntry) {
      const resolved = fs.realpathSync(current)
      emitRepository(resolved)
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      walk(path.join(current, entry.name), depth + 1)
    }
  }

  for (const rootPath of rootPaths) walk(expandTilde(rootPath), 0)
  const worktreeCandidates = repositories.filter(repository => repository.repoRoot && repository.isGitWorktree !== true)
  for (const repository of worktreeCandidates) {
    const worktrees = runGit(repository.path, ['worktree', 'list', '--porcelain']) || ''
    let currentPath: string | undefined
    for (const line of worktrees.split('\n')) {
      if (line.startsWith('worktree ')) currentPath = line.slice('worktree '.length).trim()
      if (line === '' && currentPath) {
        const resolved = canonicalConfiguredSourcePath(currentPath)
        if (rootPaths.some(root => isWithinDirectory(resolved, root))) emitRepository(resolved)
        currentPath = undefined
      }
    }
    if (currentPath) {
      const resolved = canonicalConfiguredSourcePath(currentPath)
      if (rootPaths.some(root => isWithinDirectory(resolved, root))) emitRepository(resolved)
    }
  }
  const registryPath = path.join(getConfigDir(), 'repository-identity', REPOSITORY_IDENTITY_REGISTRY_FILENAME)
  const priorRegistry = readRepositoryIdentityRegistry(registryPath)
  const observedRegistry = observeRepositoryIdentities(repositories, rootPaths)
  const reconciledRegistry = reconcileRepositoryIdentityRegistry(priorRegistry, observedRegistry.observations, observedRegistry.completeWorktreeScopes)
  const nextSettings = setSourceDiscoverySettings({ rootPaths, allowedRoots: settings.allowedRoots, intervalMinutes: settings.intervalMinutes, lastScannedAt: new Date().toISOString(), allowMissingRoots: true })
  writeRepositoryIdentityRegistry(registryPath, reconciledRegistry.registry)
  const identityByPath = new Map(reconciledRegistry.worktreePaths.map(item => [canonicalConfiguredSourcePath(item.path), item]))
  const repositoriesWithIdentity = repositories.map(repository => {
    const identity = identityByPath.get(canonicalConfiguredSourcePath(repository.path))
    return {
      ...repository,
      ...(identity ? { repositoryIdentityId: identity.repositoryId, worktreeIdentityId: identity.worktreeId } : {})
    }
  })

  return {
    settings: nextSettings,
    repositories: repositoriesWithIdentity.sort((a, b) => `${a.account}/${a.label}`.localeCompare(`${b.account}/${b.label}`)),
    telemetry: { entriesExamined, maxDepth, resultsEmitted: repositories.length, terminationReason: repositories.length >= MAX_REPO_DISCOVERY_RESULTS ? 'result_limit' : terminationReason, worktreesDiscovered: repositories.filter(repository => repository.isGitWorktree === true).length }
  }
}

/**
 * Background discovery variant. Directory traversal and Git subprocesses are
 * awaited and the traversal yields between directories/repositories so it
 * cannot monopolize the portable host's HTTP event loop.
 */
export async function discoverRepositoriesAsync(): Promise<RepositoryDiscoveryResult> {
  const settings = getSourceDiscoverySettings()
  const rootPaths = settings.rootPaths ?? (settings.rootPath ? [settings.rootPath] : [])
  const emptyTelemetry: SourceDiscoveryTelemetry = { entriesExamined: 0, maxDepth: 0, resultsEmitted: 0, terminationReason: 'completed', worktreesDiscovered: 0 }
  if (rootPaths.length === 0) return { settings, repositories: [], identityObservations: [], completeWorktreeScopes: [], telemetry: emptyTelemetry }
  const allowedRoots = settings.allowedRoots ?? rootPaths
  if (rootPaths.some(rootPath => !allowedRoots.some(allowedRoot => isWithinDirectory(rootPath, allowedRoot)))) throw new Error('Discovery root is outside the allowed roots')
  const configured = getSourcesSafe({ refreshGitMetadata: false })
  const configuredByPath = new Map(configured.map(source => [canonicalConfiguredSourcePath(source.path), source]))
  const repositories: DiscoveredRepository[] = []
  const seen = new Set<string>()
  const namingPattern = settings.namingPattern ? new RegExp(settings.namingPattern) : undefined
  let entriesExamined = 0
  let maxDepth = 0
  let terminationReason: SourceDiscoveryTelemetry['terminationReason'] = 'completed'
  const yieldToHost = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

  const emitRepository = async (resolved: string): Promise<void> => {
    if (seen.has(resolved) || repositories.length >= MAX_REPO_DISCOVERY_RESULTS) return
    await yieldToHost()
    if (await runGitAsync(resolved, ['rev-parse', '--show-superproject-working-tree'])) return
    const existing = configuredByPath.get(canonicalConfiguredSourcePath(resolved))
    const gitMetadata = await getGitSourceMetadataAsync(resolved)
    if (!gitMetadata.repoGroupId) return
    if (namingPattern && !namingPattern.test(path.basename(resolved))) return
    seen.add(resolved)
    const relativePath = path.relative(rootPaths.find(root => isWithinDirectory(resolved, root)) || resolved, resolved) || path.basename(resolved)
    const [account = 'Root'] = relativePath.split(path.sep)
    repositories.push({
      path: resolved,
      label: prettifyRepoLabel(path.basename(resolved)),
      id: existing?.id ?? generateDiscoveredSourceId(resolved),
      account,
      relativePath,
      ...gitMetadata,
      alreadyAdded: !!existing,
      sourceId: existing?.id,
      ...(existing ? { enabled: existing.enabled } : {}),
      trustStatus: 'trusted'
    })
  }

  const walk = async (current: string, depth: number): Promise<void> => {
    if (depth > MAX_REPO_DISCOVERY_DEPTH || repositories.length >= MAX_REPO_DISCOVERY_RESULTS) return
    maxDepth = Math.max(maxDepth, depth)
    const scanRoot = rootPaths.find(root => isWithinDirectory(current, root)) || rootPaths[0]
    if (isIgnoredDiscoveryPath(scanRoot, current, settings.ignorePatterns ?? DEFAULT_REPO_DISCOVERY_IGNORE_PATTERNS)) return
    const entries: fs.Dirent[] = []
    try {
      const directory = await fs.promises.opendir(current)
      for await (const entry of directory) {
        entriesExamined += 1
        entries.push(entry)
        if (entries.length > MAX_REPO_DISCOVERY_ENTRIES_PER_DIRECTORY) {
          terminationReason = 'entries_limit'
          break
        }
      }
    } catch {
      return
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    let isGitRepository = false
    try {
      const gitStat = await fs.promises.lstat(path.join(current, '.git'))
      isGitRepository = gitStat.isDirectory() || gitStat.isFile()
    } catch { /* not a repository */ }
    if (isGitRepository) {
      try { await emitRepository(await fs.promises.realpath(current)) } catch { /* path disappeared during discovery */ }
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue
      await walk(path.join(current, entry.name), depth + 1)
    }
  }

  for (const rootPath of rootPaths) await walk(expandTilde(rootPath), 0)
  const worktreeCandidates = repositories.filter(repository => repository.repoRoot && repository.isGitWorktree !== true)
  for (const repository of worktreeCandidates) {
    await yieldToHost()
    const worktrees = await runGitAsync(repository.path, ['worktree', 'list', '--porcelain']) || ''
    let currentPath: string | undefined
    const addWorktree = async (candidatePath: string): Promise<void> => {
      const resolved = canonicalConfiguredSourcePath(candidatePath)
      if (rootPaths.some(root => isWithinDirectory(resolved, root))) await emitRepository(resolved)
    }
    for (const line of worktrees.split('\n')) {
      if (line.startsWith('worktree ')) currentPath = line.slice('worktree '.length).trim()
      if (line === '' && currentPath) {
        await addWorktree(currentPath)
        currentPath = undefined
      }
    }
    if (currentPath) await addWorktree(currentPath)
  }

  const identityResult = await observeRepositoryIdentitiesAsync(repositories, rootPaths)

  const currentSettings = getSourceDiscoverySettings()
  const currentRoots = currentSettings.rootPaths ?? (currentSettings.rootPath ? [currentSettings.rootPath] : [])
  const currentAllowedRoots = currentSettings.allowedRoots ?? currentRoots
  if (JSON.stringify(currentRoots) !== JSON.stringify(rootPaths) || JSON.stringify(currentAllowedRoots) !== JSON.stringify(allowedRoots)
    || JSON.stringify(currentSettings.ignorePatterns) !== JSON.stringify(settings.ignorePatterns)
    || currentSettings.namingPattern !== settings.namingPattern) {
    throw new Error('Repository discovery settings changed during the scan; the stale result was discarded')
  }

  const registryPath = path.join(getConfigDir(), 'repository-identity', REPOSITORY_IDENTITY_REGISTRY_FILENAME)
  const priorRegistry = readRepositoryIdentityRegistry(registryPath)
  const reconciledRegistry = reconcileRepositoryIdentityRegistry(priorRegistry, identityResult.observations, identityResult.completeWorktreeScopes)
  const nextSettings = setSourceDiscoverySettings({
    rootPaths,
    allowedRoots,
    ignorePatterns: settings.ignorePatterns,
    namingPattern: settings.namingPattern,
    intervalMinutes: settings.intervalMinutes,
    lastScannedAt: new Date().toISOString(),
    allowMissingRoots: true
  })
  writeRepositoryIdentityRegistry(registryPath, reconciledRegistry.registry)
  const identityByPath = new Map(reconciledRegistry.worktreePaths.map(item => [canonicalConfiguredSourcePath(item.path), item]))
  const repositoriesWithIdentity = repositories.map(repository => {
    const identity = identityByPath.get(canonicalConfiguredSourcePath(repository.path))
    return { ...repository, ...(identity ? { repositoryIdentityId: identity.repositoryId, worktreeIdentityId: identity.worktreeId } : {}) }
  })
  return {
    settings: nextSettings,
    repositories: repositoriesWithIdentity.sort((a, b) => `${a.account}/${a.label}`.localeCompare(`${b.account}/${b.label}`)),
    identityObservations: identityResult.observations,
    completeWorktreeScopes: identityResult.completeWorktreeScopes,
    telemetry: {
      entriesExamined,
      maxDepth,
      resultsEmitted: repositories.length,
      terminationReason: repositories.length >= MAX_REPO_DISCOVERY_RESULTS ? 'result_limit' : terminationReason,
      worktreesDiscovered: repositories.filter(repository => repository.isGitWorktree === true).length
    }
  }
}

export function getSources(): KnowledgeSource[] {
  const config = loadConfig()
  const sources = ensureSources(config ?? ({} as AgentConfig))
  if (sources.length === 0 && !(config && config.sources !== undefined)) {
    throw new Error('No knowledge sources configured. Run: buildflow connect <folder>')
  }

  return sources.map(s => withSourceIndexState({
    ...s,
    path: expandTilde(s.path)
  }))
}

export function getSourcesSafe(options: SourceHydrationOptions = {}): KnowledgeSource[] {
  const config = loadConfig()
  const sources = ensureSources(config ?? ({} as AgentConfig), options)

  return sources.map(s => {
    const hydrated = { ...s, path: expandTilde(s.path) }
    return options.includeIndexState === false ? hydrated : withSourceIndexState(hydrated, { verifyCurrentBinding: options.verifyCurrentBinding })
  })
}

/** Fast status projection from persisted index state; it does not assert live Git freshness. */
export function getPersistedSourceFreshnessSummary(): Record<string, unknown> {
  const sources = getSourcesSafe(PERSISTED_SOURCE_PROJECTION_OPTIONS)
  const counts = {
    total: sources.length,
    ready: sources.filter(source => source.indexStatus === 'ready' && source.indexed === true).length,
    stale: sources.filter(source => source.freshnessState === 'stale').length,
    refreshing: sources.filter(source => source.freshnessState === 'refreshing' || source.indexStatus === 'indexing').length,
    needsAttention: sources.filter(source => source.freshnessState === 'needs_attention' || source.indexStatus === 'failed').length,
    unavailable: sources.filter(source => source.freshnessState === 'unavailable' || source.availabilityStatus === 'unavailable').length
  }
  return {
    ...counts,
    freshnessVerification: 'persisted_unverified',
    summary: `${counts.ready}/${counts.total} sources indexed; current Git freshness is not verified`,
    ...(counts.stale > 0 ? { action: 'refreshing stale sources' } : {})
  }
}

export function getEnabledSources(options: SourceHydrationOptions = {}): KnowledgeSource[] {
  if (options.includeIndexState === false) {
    const config = loadConfig()
    return ensureSources(config ?? ({} as AgentConfig), options).filter(source => isSourcePathAvailable(source.path))
      .map(source => ({ ...source, path: expandTilde(source.path) }))
      .filter(s => s.enabled)
  }
  return getSources().filter(s => s.enabled && isSourcePathAvailable(s.path))
}

export function getActiveSourceContext(options: SourceHydrationOptions = {}): { mode: ActiveSourcesMode; activeSourceIds: string[]; sources: KnowledgeSource[] } {
  const config = loadConfig()
  if (!config) {
    return { mode: 'all', activeSourceIds: [], sources: [] }
  }

  return reconcileActiveSources(config, { ...options, persist: false })
}

export function setActiveSourceContext(mode: ActiveSourcesMode, activeSourceIds: string[] = [], options: SourceHydrationOptions = {}): { mode: ActiveSourcesMode; activeSourceIds: string[]; sources: KnowledgeSource[] } {
  const config = loadConfig()
  if (!config) throw new Error('Please run: buildflow init')
  const sources = getEnabledSources(options)
  const ids = new Set(sources.map(s => s.id))
  const uniqueIds = Array.from(new Set(activeSourceIds
    .filter(id => typeof id === 'string' && id.length > 0)
    .map(id => resolveConfiguredSourceId(id, sources))))
  const invalidIds = uniqueIds.filter(id => !ids.has(id))
  if (invalidIds.length > 0) {
    throw new Error(`Unknown or disabled sourceId(s): ${invalidIds.join(', ')}`)
  }
  if (mode === 'single' && uniqueIds.length !== 1) throw new Error('single mode requires exactly one activeSourceId')
  if (mode === 'multi' && uniqueIds.length === 0) throw new Error('multi mode requires one or more activeSourceIds')
  const expandedIds = mode === 'all' ? sources.map(s => s.id) : expandSourceIdsToBranchGroups(sources, uniqueIds)
  const nextMode = mode === 'single' && expandedIds.length > 1 ? 'multi' : mode
  config.activeSourcesMode = nextMode
  config.activeSourceIds = nextMode === 'all' ? sources.map(s => s.id) : expandedIds
  persistConfig(config)
  return reconcileActiveSources(config, options)
}

export function getWriteMode(): WriteMode {
  const config = loadConfig()
  return config?.writeMode || 'safeWrites'
}

export function setWriteMode(writeMode: WriteMode): WriteMode {
  const config = loadConfig()
  if (!config) throw new Error('Please run: buildflow init')
  config.writeMode = writeMode
  persistConfig(config)
  return getWriteMode()
}

export function addSource(pathInput: string, label?: string, id?: string): KnowledgeSource[] {
  const config = loadConfig()
  if (!config) {
    throw new Error('Please run: buildflow init')
  }

  if (!pathInput) {
    throw new Error('Knowledge source path required')
  }

  const expanded = expandTilde(pathInput)
  if (!fs.existsSync(expanded)) {
    throw new Error(`Knowledge source folder not found: ${expanded}`)
  }
  if (!fs.statSync(expanded).isDirectory()) {
    throw new Error(`Not a directory: ${expanded}`)
  }
  fs.accessSync(expanded, fs.constants.R_OK)

  const sources = ensureSources(config)
  const sourceId = id || generateSourceIdFromPath(expanded)
  if (sources.some(source => source.id === sourceId)) {
    throw new Error(`Knowledge source with ID "${sourceId}" already exists`)
  }

  sources.push(withSourceDefaults({
    id: sourceId,
    label: label || path.basename(expanded),
    path: expanded,
    enabled: true,
    type: 'unknown'
  }))

  persistSources(config, sources)
  upsertIndexState(sourceId, { indexed: false, indexStatus: 'pending', discoveredAt: new Date().toISOString() })
  if (!config.vaultPath) {
    config.vaultPath = expanded
  }
  saveConfig(config)

  return getSources()
}

export function removeSource(sourceId: string): KnowledgeSource[] {
  const config = loadConfig()
  if (!config) {
    throw new Error('Please run: buildflow init')
  }

  const sources = ensureSources(config)
  const nextSources = sources.filter(source => source.id !== sourceId)
  if (nextSources.length === sources.length) {
    throw new Error(`Knowledge source not found: ${sourceId}`)
  }

  persistSources(config, nextSources)
  return getSources()
}

export function setSourceEnabled(sourceId: string, enabled: boolean): KnowledgeSource[] {
  const config = loadConfig()
  if (!config) {
    throw new Error('Please run: buildflow init')
  }

  const sources = ensureSources(config)
  const sourceIdsToToggle = getRepoGroupSourceIds(sources, sourceId)
  const sourceIdSet = new Set(sourceIdsToToggle)
  const nextSources = sources.map(source => {
    if (!sourceIdSet.has(source.id)) {
      return source
    }

    return withSourceDefaults({
      ...source,
      enabled,
      ...(enabled ? { disabledReason: undefined } : { disabledReason: 'user' as const })
    })
  })

  if (sourceIdsToToggle.length === 0) {
    throw new Error(`Knowledge source not found: ${sourceId}`)
  }

  persistSources(config, nextSources)
  for (const toggledSourceId of sourceIdsToToggle) {
    if (enabled) {
      upsertIndexState(toggledSourceId, {
        indexed: false,
        indexStatus: 'pending',
        indexedFileCount: 0,
        indexError: undefined
      })
    } else {
      upsertIndexState(toggledSourceId, {
        indexed: false,
        indexStatus: 'disabled',
        indexError: undefined
      })
    }
  }
  return reconcileActiveSources(config).sources
}

export function setSourceAutoIndex(sourceId: string, settings: { enabled?: boolean; intervalMinutes?: number }): KnowledgeSource[] {
  const config = loadConfig()
  if (!config) {
    throw new Error('Please run: buildflow init')
  }

  const sources = ensureSources(config)
  let found = false
  const nextSources = sources.map(source => {
    if (source.id !== sourceId) return source
    found = true
    return withSourceDefaults({
      ...source,
      autoIndexEnabled: typeof settings.enabled === 'boolean' ? settings.enabled : source.autoIndexEnabled,
      autoIndexIntervalMinutes: settings.intervalMinutes === undefined ? source.autoIndexIntervalMinutes : normalizeAutoIndexIntervalMinutes(settings.intervalMinutes)
    })
  })

  if (!found) {
    throw new Error(`Knowledge source not found: ${sourceId}`)
  }

  persistSources(config, nextSources)
  return reconcileActiveSources(config).sources
}

export function markSourceAutoIndexed(sourceId: string, timestamp = new Date().toISOString()): KnowledgeSource[] {
  const config = loadConfig()
  if (!config) {
    throw new Error('Please run: buildflow init')
  }

  const sources = ensureSources(config)
  let changed = false
  const nextSources = sources.map(source => {
    if (source.id !== sourceId) return source
    changed = true
    return withSourceDefaults({ ...source, lastAutoIndexedAt: timestamp })
  })

  if (changed) {
    persistSources(config, nextSources)
  }

  return getSourcesSafe()
}

type SourceIndexStatusUpdate = {
    indexed?: boolean
    indexStatus: SourceIndexStatus
    indexedFileCount?: number
    indexProgressCompleted?: number
    indexProgressTotal?: number
    lastIndexedAt?: string
    indexError?: string
    indexFailureCode?: IndexScanFailureCode
    sourceRevision?: string
    observedRevision?: string
    sourceBranchName?: string
    observedBranchName?: string
    sourcePathIdentity?: string
    sourceWorktreeIdentity?: string
    observedWorktreeIdentity?: string
    indexPolicyVersion?: string
    indexExclusionVersion?: string
    indexPolicyIdentity?: string
    indexSchemaVersion?: string
    indexScanResultLimit?: number
    indexGeneration?: string
    freshnessState?: SourceFreshnessState
    refreshReason?: string
    changedPathCount?: number
    lastRefreshFailureAt?: string
    retryCount?: number
    retryAfterAt?: string
    discoveredAt?: string
    queuedAt?: string
    indexingAt?: string
    readyAt?: string
}

function persistSourceIndexStatus(sourceId: string, record: SourceIndexStatusUpdate, binding: SourceIndexBinding | undefined): void {
  const boundRecord = {
    ...record,
    ...(record.indexStatus === 'ready' ? { indexError: undefined, indexFailureCode: undefined } : {}),
    ...(binding && record.indexStatus === 'ready' ? {
      sourceRevision: binding.sourceRevision,
      sourceBranchName: binding.sourceBranchName,
      sourcePathIdentity: binding.sourcePathIdentity,
      sourceWorktreeIdentity: binding.sourceWorktreeIdentity,
      observedRevision: binding.sourceRevision,
      observedBranchName: binding.sourceBranchName,
      observedWorktreeIdentity: binding.sourceWorktreeIdentity,
      indexPolicyVersion: binding.indexPolicyVersion,
      indexExclusionVersion: binding.indexExclusionVersion,
      indexPolicyIdentity: binding.indexPolicyIdentity,
      indexSchemaVersion: binding.indexSchemaVersion,
      indexGeneration: record.lastIndexedAt,
      freshnessState: 'ready' as const
    } : {}),
    ...(binding && record.indexStatus === 'failed' ? {
      observedRevision: binding.sourceRevision,
      observedBranchName: binding.sourceBranchName,
      observedWorktreeIdentity: binding.sourceWorktreeIdentity
    } : {})
  }
  upsertIndexState(sourceId, boundRecord)
}

export function setSourceIndexStatus(sourceId: string, record: SourceIndexStatusUpdate): void {
  // Binding is needed at completion (and at a terminal failure), not for each
  // progress tick. Avoiding Git status work on every 25-file callback keeps
  // foreground indexing responsive.
  const binding = record.indexStatus === 'ready' || record.indexStatus === 'failed'
    ? getSourceIndexBinding(sourceId)
    : undefined
  persistSourceIndexStatus(sourceId, record, binding)
}

/** Terminal index transitions must not block the portable host's event loop on Git. */
export async function setSourceIndexStatusAsync(sourceId: string, record: SourceIndexStatusUpdate, expectedIndexPolicyIdentity?: string): Promise<boolean> {
  const binding = record.indexStatus === 'ready' || record.indexStatus === 'failed'
    ? await getSourceIndexBindingAsync(sourceId)
    : undefined
  const currentConfig = expectedIndexPolicyIdentity ? loadConfig() : undefined
  const currentSource = currentConfig
    ? getAllConfiguredSources(currentConfig, { refreshGitMetadata: false }).find(item => item.id === sourceId)
    : undefined
  // A long-running scan must not be declared ready under a policy that changed
  // after the scan started. Return false so its caller can leave the source
  // pending instead of binding stale scan results to the latest config. Re-read
  // the config after async Git hydration, which may itself overlap a config edit.
  if (record.indexStatus === 'ready'
    && expectedIndexPolicyIdentity
    && (binding?.indexPolicyIdentity !== expectedIndexPolicyIdentity
      || !currentSource
      || indexScanPolicyIdentityForDepth(currentSource.indexScanMaxDepth) !== expectedIndexPolicyIdentity)) return false
  persistSourceIndexStatus(sourceId, record, binding)
  return true
}

export function markSourceIndexPending(sourceId: string): void {
  upsertIndexState(sourceId, {
    indexed: false,
    indexStatus: 'pending',
    indexedFileCount: 0,
    indexError: undefined,
    freshnessState: 'preparing',
    queuedAt: new Date().toISOString()
  })
}

export function getVaultPath(): string {
  const config = loadConfig()
  if (!config?.vaultPath) {
    throw new Error('No vault path configured. Run: buildflow connect <folder>')
  }

  return expandTilde(config.vaultPath)
}

export function getInboxSourceId(): string {
  const config = loadConfig()
  return config?.inboxSourceId || 'mind'
}

export function getLocalPort(): number {
  const config = loadConfig()
  return config?.localPort ?? 3052
}

export function getWorkspaces(): Workspace[] {
  const config = loadConfig()
  if (config?.workspaces && config.workspaces.length > 0) {
    return config.workspaces
  }

  if (config?.vaultPath) {
    return [
      {
        name: 'vault',
        root: config.vaultPath,
        mode: 'default'
      }
    ]
  }

  return []
}

export function getWorkspace(name: string): Workspace | null {
  const workspaces = getWorkspaces()
  return workspaces.find(ws => ws.name === name) ?? null
}
