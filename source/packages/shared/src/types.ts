export type SearchResult = {
  sourceId: string
  path: string
  title: string
  score: number
  snippet: string
  modifiedAt: string
  sizeBytes?: number
}

export type FileContent = {
  sourceId?: string
  path: string
  content: string
  truncated?: boolean
  sizeBytes?: number
  modifiedAt?: string
  error?: string
}

export type FileCreated = {
  sourceId?: string
  path: string
  created: boolean
  verified: boolean
  verifiedAt: string
  bytesOnDisk: number
  contentHash: string
  contentPreview: string
}

export type FileAppended = {
  sourceId?: string
  path: string
  appended: boolean
  verified: boolean
  verifiedAt: string
  bytesOnDisk: number
  contentHash: string
  contentPreview: string
}

export type IndexedDoc = {
  sourceId: string
  id: string
  path: string
  title: string
  extension: string
  modifiedAt: string
  size: number
  tags: string[]
  contentPreview: string
  content: string
}

export type KnowledgeSource = {
  id: string
  label: string
  path: string
  enabled: boolean
  type?: string
  repoGroupId?: string
  /** Canonical registry identity; repoGroupId remains a compatibility alias. */
  repositoryIdentityId?: string
  /** Stable physical worktree identity; independent of branch and HEAD. */
  worktreeIdentityId?: string
  /** Stable logical repository identity carried by a private source-location witness. */
  logicalRepositoryIdentityId?: string
  /** Stable checkout/folder identity carried by a private source-location witness. */
  locationIdentityId?: string
  /** Credential-free SHA-256 fingerprints used only to flag possible cloned duplicates for owner review. */
  remoteIdentityDigests?: string[]
  repoRoot?: string
  branchName?: string
  availableBranches?: string[]
  isGitWorktree?: boolean
  isManagedWorktree?: boolean
  active?: boolean
  indexed?: boolean
  indexStatus?: 'ready' | 'pending' | 'indexing' | 'failed' | 'disabled' | 'unknown'
  indexedFileCount?: number
  indexProgressCompleted?: number
  indexProgressTotal?: number
  lastIndexedAt?: string
  indexError?: string
  indexFailureCode?: 'FAILED_DEPTH' | 'FAILED_BUDGET' | 'FAILED_IO' | 'STALE_POLICY' | 'RECONCILIATION_REQUIRED'
  sourceRevision?: string
  observedRevision?: string
  sourceBranchName?: string
  observedBranchName?: string
  sourceWorktreeIdentity?: string
  observedWorktreeIdentity?: string
  indexGeneration?: string
  indexSchemaVersion?: string
  freshnessState?: 'discovered' | 'preparing' | 'ready' | 'unverified' | 'stale' | 'refreshing' | 'needs_attention' | 'unavailable'
  refreshReason?: string
  changedPathCount?: number
  lastRefreshFailureAt?: string
  retryCount?: number
  retryAfterAt?: string
  availabilityStatus?: 'discovered' | 'preparing' | 'ready' | 'needs_attention' | 'unavailable' | 'stale' | 'removed'
  availabilityReason?: string
  autoIndexEnabled?: boolean
  autoIndexIntervalMinutes?: number
  /** Optional per-source traversal depth; all other scanner budgets stay global. */
  indexScanMaxDepth?: number
  lastAutoIndexedAt?: string
  writePolicy?: Record<string, unknown>
  /**
   * Set by automatic discovery when the source was registered automatically.
   * Enables the discovery reconciler to distinguish system-managed sources
   * from manually registered ones and apply appropriate recovery policies.
   */
  autoRegistered?: boolean
  /**
   * Records why a source is disabled.
   * - 'user': explicit operator intent; the reconciler will never auto-recover.
   * - 'system': a system policy suspended the source; the reconciler may
   *   re-enable it when the blocking condition is resolved (e.g. path restored).
   * Absent on enabled sources or on sources disabled before this field was added.
   */
  disabledReason?: 'user' | 'system'
}

export type DiscoveredRepository = {
  path: string
  label: string
  id: string
  account: string
  relativePath: string
  repoGroupId?: string
  remoteIdentityDigests?: string[]
  repositoryIdentityId?: string
  worktreeIdentityId?: string
  repoRoot?: string
  branchName?: string
  availableBranches?: string[]
  isGitWorktree?: boolean
  alreadyAdded?: boolean
  sourceId?: string
  enabled?: boolean
  trustStatus?: 'trusted'
}

export type SourceDiscoverySettings = {
  rootPath?: string
  /** Additional bounded roots; rootPath remains the compatibility primary root. */
  rootPaths?: string[]
  allowedRoots?: string[]
  ignorePatterns?: string[]
  namingPattern?: string
  trustMode?: 'git_non_symlink'
  intervalMinutes: number
  lastScannedAt?: string
}

export type SourceDiscoveryTelemetry = {
  entriesExamined: number
  maxDepth: number
  resultsEmitted: number
  terminationReason: 'completed' | 'depth_limit' | 'entries_limit' | 'result_limit'
  worktreesDiscovered?: number
}

export type ActiveSourcesMode = 'single' | 'multi' | 'all'
export type WriteMode = 'readOnly' | 'artifactsOnly' | 'safeWrites'

export type ToolCallMessage = {
  id: string
  tool: string
  input: Record<string, unknown>
}

export type ToolResponseMessage = {
  id: string
  status: 'success' | 'error'
  result?: Record<string, unknown>
  error?: string
}

export type Device = {
  id: string
  userId: string
  name: string
  deviceToken: string
  status: 'online' | 'offline'
  lastSeenAt?: string
  createdAt: string
}

export type User = {
  id: string
  email: string
  apiKey: string
  createdAt: string
}

export type Workspace = {
  name: string
  root: string
  mode: 'read_only' | 'default'
  includePatterns?: string[]
  excludePatterns?: string[]
}

export type WorkspaceConfiguration = {
  schemaVersion: 1
  workspaces: WorkspaceConfigurationEntry[]
  knowledgeProviders: ConfiguredProvider[]
  capabilityProviders: ConfiguredProvider[]
}

export type WorkspaceConfigurationEntry = Workspace & {
  workspaceId: string
  enabled: boolean
}

export type ConfiguredProvider = {
  providerId: string
  manifestPath: string
  enabled: boolean
  ownerType: 'user' | 'workspace' | 'organization'
  ownerId: string
}

export type TreeNode = {
  name: string
  type: 'file' | 'directory'
  path: string
  size?: number
  modifiedAt?: string
}

export type GrepMatch = {
  file: string
  line: number
  content: string
  context?: string
}

export type ContextAssembly = {
  workspace: string
  summary: string
  tree: TreeNode[]
  docs: SearchResult[]
  entrypoints: string[]
  keyFiles: FileContent[]
}
