import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import type { IndexedDoc } from '@mastermind/shared'
import { getConfigDir } from '../utils/paths'
import { assertSourceRelocationAdmissionOpen } from './source-relocation-admission'
import { allowsAutomaticStartupWork } from './host-startup-policy'
import type { IndexScanFailureCode } from './index-scan-policy'

export type SourceIndexStatus = 'ready' | 'pending' | 'indexing' | 'failed' | 'disabled' | 'unknown'
export type SourceFreshnessState = 'discovered' | 'preparing' | 'ready' | 'unverified' | 'stale' | 'refreshing' | 'needs_attention' | 'unavailable'

export type SourceIndexRecord = {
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
  /** Result ceiling used by the latest index attempt; absent means legacy state. */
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

export type SourceIndexState = Record<string, SourceIndexRecord>

const INDEX_STATE_FILENAME = 'index-state.json'
let pendingWrite: NodeJS.Timeout | null = null
let pendingState: SourceIndexState | null = null
let pendingStatePath: string | null = null

export function getIndexStatePath(): string {
  return path.join(getConfigDir(), INDEX_STATE_FILENAME)
}

export function loadIndexState(): SourceIndexState {
  const statePath = getIndexStatePath()
  // Pending writes are authoritative inside the current process. Reading the
  // on-disk snapshot here used to lose back-to-back mutations during the
  // 500 ms debounce window (for example disable -> enable -> list).
  if (pendingState && pendingStatePath === statePath) return pendingState
  if (!fs.existsSync(statePath)) return {}
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf-8'))
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    const state = parsed as SourceIndexState
    let changed = false
    for (const [sourceId, record] of Object.entries(state)) {
      if (!record || typeof record !== 'object' || Array.isArray(record)) {
        delete state[sourceId]
        changed = true
        continue
      }
      if (record.indexStatus === 'indexing') {
        state[sourceId] = {
          ...record,
          indexStatus: record.indexError ? 'failed' : 'pending',
          indexed: false
        }
        changed = true
      }
    }
    // Maintenance startup may inspect the existing index-state projection but
    // must not normalize interrupted entries or rewrite the persisted file.
    if (changed && allowsAutomaticStartupWork(process.env)) saveIndexState(state)
    return state
  } catch {
    return {}
  }
}

export function saveIndexState(state: SourceIndexState, immediate: boolean = false): void {
  assertSourceRelocationAdmissionOpen()
  const statePath = getIndexStatePath()
  if (pendingState && pendingStatePath && pendingStatePath !== statePath) {
    if (pendingWrite) clearTimeout(pendingWrite)
    pendingWrite = null
    _flushIndexState()
  }
  pendingState = state
  pendingStatePath = statePath
  if (immediate) {
    if (pendingWrite) clearTimeout(pendingWrite)
    pendingWrite = null
    _flushIndexState()
  } else if (!pendingWrite) {
    pendingWrite = setTimeout(_flushIndexState, 500)
  }
}

function _flushIndexState(): void {
  if (!pendingState) return
  const statePath = pendingStatePath || getIndexStatePath()
  const dir = path.dirname(statePath)
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  const temporary = `${statePath}.${process.pid}.${crypto.randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, JSON.stringify(pendingState, null, 2), { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    fs.renameSync(temporary, statePath)
  } finally {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch {}
  }
  pendingWrite = null
  pendingState = null
  pendingStatePath = null
}

export function upsertIndexState(sourceId: string, record: Partial<SourceIndexRecord>): SourceIndexState {
  const state = loadIndexState()
  const current = state[sourceId] || { indexStatus: 'unknown' }
  const next: SourceIndexRecord = {
    ...current,
    ...record,
    indexStatus: record.indexStatus || current.indexStatus || 'unknown'
  }
  // Optional fields are also the explicit clear signal used when a source
  // moves from a failed/indexing state back to a healthy terminal state.
  for (const [key, value] of Object.entries(record)) {
    if (value === undefined) delete (next as Record<string, unknown>)[key]
  }
  state[sourceId] = next
  saveIndexState(state)
  return state
}

export function flushIndexStateOnShutdown(): void {
  if (pendingWrite) {
    clearTimeout(pendingWrite)
    _flushIndexState()
  }
}

export function getIndexRecord(sourceId: string): SourceIndexRecord | undefined {
  return loadIndexState()[sourceId]
}

/**
 * Reconciliation only updates the observed document count. It must not infer
 * readiness from documents left by an older or interrupted build; readiness is
 * established by the explicit successful build transition and revision check.
 */
export function reconcileIndexRecord(current: SourceIndexRecord | undefined, indexedFileCount: number): SourceIndexRecord {
  const indexStatus = current?.indexStatus && current.indexStatus !== 'unknown'
    ? current.indexStatus
    : 'pending'
  return {
    ...(current || {}),
    indexed: indexStatus === 'ready',
    indexStatus,
    indexedFileCount,
    indexError: indexStatus === 'ready' ? undefined : current?.indexError
  }
}

export function reconcileIndexStateFromDocs(docs: IndexedDoc[], sources: Array<{ id: string; enabled: boolean }>): void {
  const state = loadIndexState()
  const counts = docs.reduce<Record<string, number>>((acc, doc) => {
    acc[doc.sourceId] = (acc[doc.sourceId] || 0) + 1
    return acc
  }, {})

  for (const source of sources) {
    if (!source.enabled) {
      state[source.id] = {
        ...(state[source.id] || {}),
        indexed: false,
        indexStatus: 'disabled',
        indexedFileCount: counts[source.id] || 0,
        indexError: state[source.id]?.indexError
      }
      continue
    }

    const indexedFileCount = counts[source.id] || 0
    const current = state[source.id]
    state[source.id] = reconcileIndexRecord(current, indexedFileCount)
  }

  saveIndexState(state)
}
