import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { getConfigDir } from '../utils/paths'
import { evaluateResumeWorkflow } from './resume-workflow'
import { appendAgentEvent, listAgentEvents } from './agent-events'
import {
  assessWorkbenchRunLiveness,
  isReconciledStaleWorkbenchRun,
  WORKBENCH_STALE_RUN_REASON
} from './workbench-run-lifecycle'
import { synchronizeWorkbenchRunSession, workbenchSessionIdForRun } from './workbench-run-session'
import { getWorkbenchSession, type WorkbenchSessionStoreOptions } from './workbench-session-store'
import {
  createRunExecutionBudget,
  normalizeRunExecutionBudget,
  narrowRunExecutionBudget,
  consumeRunPacketCycle,
  consumeRunRepairAttempt,
  evaluateRunExecutionBudget,
  pauseRunExecutionBudget,
  resumeRunExecutionBudget,
  synchronizeRunRepairAttempts,
  type RunExecutionBudget,
  type RunExecutionBudgetLimits
} from './run-budget'
import { normalizeCompiledRunPlan, type CompiledRunPlan } from './roadmap-to-run-plan'
import { buildResumeProjection, isResumeProjectionFresh, type ResumeProjection } from './resume-projection'
import { buildHandoffProjection, classifyHandoffTransition, type HandoffProjection } from './handoff-projection'
import { normalizeFollowUpContext, type WorkbenchContinuationContext } from './workbench-follow-up-context'
import { getWorkbenchPacketRecord, listWorkbenchPacketRecords } from './workbench-packet-store'
import { getWorkbenchPacketResult } from './workbench-packet-results'
import { exhaustWorkbenchRepairState, getWorkbenchRepairState } from './workbench-repair-state'
import { getSourcesSafe, isSourcePathAvailable } from './config'

export const WORKBENCH_RUN_SCHEMA_VERSION = 1 as const
const COMPLETED_RUN_PROJECTION_RETENTION_MS = 10 * 60 * 1000
const WORKBENCH_ACTION_RUN_STALE_AFTER_MS = 2 * 60 * 1000
const MAX_HISTORICAL_RUN_RECONCILIATIONS_PER_PROJECTION = 5
// Bounded Action runs are disposable lifecycle projections. Their durable
// read result and evidence have separate bounded stores, while owner-created
// runs remain retained for explicit continuation and audit history.
const MAX_PERSISTED_BOUNDED_TERMINAL_RUNS = 256

export type AgentJobStatus = 'queued' | 'running' | 'paused' | 'cancelled' | 'needs_confirmation' | 'blocked' | 'completed' | 'failed'
export type BlockedRunDisposition = 'resumable' | 'historical'
export type PausedRunDisposition = 'resumable' | 'historical'
export type AgentJobMode = 'repo_agent'
export type AgentAutonomyLevel = 'supervised' | 'hands_off_safe'

export type WorkbenchGoalContext = {
  scope: string[]
  knownFiles: string[]
  continuation?: WorkbenchContinuationContext
}

export type WorkbenchRunResumeState = {
  nextTaskId?: string
  nextFiles: string[]
  nextSymbols: string[]
  instructions: string[]
}

export type WorkbenchRunMetrics = {
  completedPackets: number
  failedPackets: number
  repairAttempts: number
  userSupervisionEvents: number
}

export type AgentJobAction =
  | 'select_source'
  | 'requirements'
  | 'roadmap'
  | 'implementation_plan'
  | 'phase_plan'
  | 'execute_task'
  | 'review_task'
  | 'hardening'
  | 'update_docs'
  | 'validate'
  | 'repair'
  | 'cleanup'
  | 'git_status'
  | 'commit_review'
  | 'final_handoff'

export type AgentJobStep = {
  id: string
  title: string
  status: 'pending' | 'running' | 'completed' | 'blocked'
  action: AgentJobAction
  description: string
}

export type AgentTaskStatus = 'pending' | 'running' | 'completed' | 'blocked' | 'failed' | 'skipped'

export type AgentJobTask = {
  id: string
  title: string
  status: AgentTaskStatus
  description: string
  acceptanceCriteria: string[]
  validation: string[]
  completedAt?: string
  blockedReason?: string
}

export type AgentJobPhase = {
  id: string
  title: string
  status: AgentTaskStatus
  tasks: AgentJobTask[]
}

export type WorkbenchRunPushAuthority = {
  remote: string
  branch: string
  localBranch: string
  remoteUrlSha256: string
}

export type WorkbenchRunPushDelivery = {
  status: 'pushed' | 'already_current' | 'failed'
  remote: string
  branch: string
  commitHash: string
  completedAt: string
  message?: string
}

const MAX_ROADMAP_PHASES = 20
const MAX_ROADMAP_TASKS = 100

function validateRoadmapInput(value: unknown): asserts value is AgentJobPhase[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ROADMAP_PHASES) {
    throw new Error(`roadmapPhases must contain 1-${MAX_ROADMAP_PHASES} phases.`)
  }
  const phases = value as unknown[]
  if (phases.some(phase => !phase || typeof phase !== 'object' || Array.isArray(phase))) {
    throw new Error('each roadmap phase must be an object.')
  }
  const typedPhases = phases as Array<Record<string, unknown>>
  if (typedPhases.some(phase => typeof phase.id !== 'string' || !phase.id.trim() || typeof phase.title !== 'string' || !phase.title.trim() || !Array.isArray(phase.tasks) || phase.tasks.length < 1 || phase.tasks.length > 20)) {
    throw new Error('each roadmap phase must have an id, title, and 1-20 tasks.')
  }
  const tasks = typedPhases.flatMap(phase => phase.tasks as unknown[])
  if (tasks.length < 1 || tasks.length > MAX_ROADMAP_TASKS) {
    throw new Error(`roadmapPhases must contain 1-${MAX_ROADMAP_TASKS} tasks.`)
  }
  if (new Set(typedPhases.map(phase => phase.id)).size !== typedPhases.length) {
    throw new Error('roadmap phase ids must be unique.')
  }
  if (tasks.some(task => !task || typeof task !== 'object' || Array.isArray(task))) {
    throw new Error('each roadmap task must be an object.')
  }
  const typedTasks = tasks as Array<Record<string, unknown>>
  if (typedTasks.some(task => typeof task.id !== 'string' || !task.id.trim() || typeof task.title !== 'string' || !task.title.trim() || !['pending', 'running'].includes(String(task.status)))) {
    throw new Error('new roadmap tasks must have ids and titles and start pending or running.')
  }
  if (new Set(typedTasks.map(task => task.id)).size !== typedTasks.length) throw new Error('roadmap task ids must be unique.')
  const runningTaskIndex = typedTasks.findIndex(task => task.status === 'running')
  if (runningTaskIndex === -1 || typedTasks.filter(task => task.status === 'running').length !== 1) {
    throw new Error('a new roadmap must contain exactly one running task; all later tasks must be pending.')
  }
  if (runningTaskIndex !== 0) {
    throw new Error('the first task in a new roadmap must be the running task; later tasks must be pending.')
  }
}

export type AgentJob = {
  runVersion: typeof WORKBENCH_RUN_SCHEMA_VERSION
  id: string
  sourceId: string
  originRequestId?: string
  goal: string
  goalContext?: WorkbenchGoalContext
  mode: AgentJobMode
  planVersion: number
  startingCommit?: string
  currentCommit?: string
  pushAuthority?: WorkbenchRunPushAuthority
  pushDelivery?: WorkbenchRunPushDelivery
  activePacketId?: string
  completedPacketIds: string[]
  resumeState: WorkbenchRunResumeState
  metrics: WorkbenchRunMetrics
  executionBudget: RunExecutionBudget
  status: AgentJobStatus
  createdAt: string
  updatedAt: string
  maxIterations: number
  currentIteration: number
  autonomyLevel: AgentAutonomyLevel
  documentationPath: string
  reviewEveryStep: boolean
  /** True when commit/push flags were recorded under the explicit-authority policy. */
  gitAuthorityExplicit: boolean
  autoCommit: boolean
  autoPush: boolean
  requiresConfirmation: boolean
  confirmationReason?: string
  blockedReason?: string
  /** Explicitly distinguishes a blocked workflow that can continue from historical evidence. */
  blockedDisposition?: BlockedRunDisposition
  pausedDisposition?: PausedRunDisposition
  steps: AgentJobStep[]
  roadmapPhases: AgentJobPhase[]
  activeTaskId?: string
  completedTaskCount: number
  lastAcceptedTaskDelta: number
  nextActions: string[]
  summary: string
  handoffPath: string
  resumeInstructions: string[]
  fallbackPrompt?: string
  lastKnownGitStatus?: string
  /** Persisted deterministic roadmap-to-run compilation for restart-safe continuation. */
  compiledPlan?: CompiledRunPlan
  /** Persisted compact continuation capsule; rebuilt on lifecycle transitions or explicit resume. */
  resumeProjection?: ResumeProjection
  /** Last meaningful transition rendered through the existing handoff projection. */
  handoffProjection?: HandoffProjection
}

export type CompactProgress = {
  percent?: number
  numerator?: number
  denominator?: number
  bar: string
  accessibleLabel: string
  confidence: 'exact' | 'unknown'
}

export type CompactStatusProjection = {
  repository: string
  runId: string
  status: AgentJobStatus
  phaseId?: string
  phaseTitle?: string
  taskId?: string
  taskTitle?: string
  overall: CompactProgress
  phase: CompactProgress
  task: CompactProgress
  deltaCount: number
  deltaPercent: number
  currentPosition: string
  blocker?: string
  nextAction?: string
  executionProfile: {
    engine: 'direct'
    autonomy: AgentAutonomyLevel
  }
  text: string
  narrowText: string
}

export type CompactAgentJob = Pick<
  AgentJob,
  | 'id'
  | 'sourceId'
  | 'status'
  | 'currentIteration'
  | 'maxIterations'
  | 'activeTaskId'
  | 'activePacketId'
  | 'completedTaskCount'
  | 'lastAcceptedTaskDelta'
  | 'nextActions'
  | 'summary'
  | 'handoffPath'
  | 'autoCommit'
  | 'autoPush'
  | 'requiresConfirmation'
  | 'confirmationReason'
  | 'blockedReason'
  | 'blockedDisposition'
  | 'pausedDisposition'
  | 'lastKnownGitStatus'
> & {
  totalTaskCount: number
  activeTask?: {
    id: string
    title: string
    phaseTitle: string
    status: AgentTaskStatus
    acceptanceCriteria: string[]
    validation: string[]
  }
  roadmapSummary: Array<{
    id: string
    title: string
    status: AgentTaskStatus
    completedTasks: number
    totalTasks: number
  }>
  compiledPlan?: {
    planId: string
    planDigest: string
    status: CompiledRunPlan['status']
    currentTaskId?: string
    currentPacketId?: string
    packetCount: number
    schedulerReadyPacketCount: number
    gateKinds: string[]
    stopKinds: string[]
  }
  compactStatus: CompactStatusProjection
}

const jobs = new Map<string, AgentJob>()
let loadedJobsFileSignature: string | undefined
const MAX_GOAL_LENGTH = 3000
const MAX_ITERATIONS = 40
const JOB_STORE_PATH = path.join(getConfigDir(), 'agent-jobs.json')
const BOUNDED_JOB_STORE_PATH = path.join(getConfigDir(), 'bounded-action-runs.json')
let legacyBoundedJobsInMainStore = false
// Compact job payloads are returned to GPT Actions repeatedly; keep summaries short.
const COMPACT_TEXT_LIMIT = 420
const COMPACT_LIST_ITEM_LIMIT = 160
const SECRET_LIKE_PATTERNS = [
  'BEGIN RSA' + ' PRIVATE KEY',
  'BEGIN OPENSSH' + ' PRIVATE KEY',
  'BEGIN EC' + ' PRIVATE KEY',
  'g' + 'hp_',
  'github_' + 'pat_',
  's' + 'k_live_',
  'r' + 'k_live_',
  'xox' + 'b-',
  'A' + 'KIA',
  'A' + 'Iza'
]

function sanitizeGoal(goal: string): string {
  const cleaned = String(goal || '').trim()
  if (!cleaned) throw new Error('goal is required')
  if (cleaned.length > MAX_GOAL_LENGTH) throw new Error(`goal is too long; maximum ${MAX_GOAL_LENGTH} characters`)
  if (SECRET_LIKE_PATTERNS.some(pattern => cleaned.includes(pattern))) throw new Error('goal contains secret-looking content')
  return cleaned
}

function normalizeDocumentationPath(value?: string): string {
  const normalized = String(value || 'docs/product/agent-mode-progress.md')
    .replace(/\\/g, '/')
    .replace(/^\/+/, '')
    .replace(/\/+/g, '/')
    .trim()
  if (!normalized || normalized.includes('..') || normalized.startsWith('/')) return 'docs/product/agent-mode-progress.md'
  return normalized
}

function buildSteps(): AgentJobStep[] {
  return [
    { id: 'select_source', title: 'Lock source scope', status: 'pending', action: 'select_source', description: 'Confirm the sourceId and use it explicitly for every inspect, read, write, command, and sequential job call.' },
    { id: 'requirements', title: 'Capture requirements', status: 'pending', action: 'requirements', description: 'Extract goals, constraints, acceptance criteria, risks, assumptions, and no-access boundaries from the prompt and repo evidence.' },
    { id: 'roadmap', title: 'Create roadmap', status: 'pending', action: 'roadmap', description: 'Turn requirements into phases with value, dependencies, validation strategy, and stopping conditions.' },
    { id: 'implementation_plan', title: 'Write implementation plan', status: 'pending', action: 'implementation_plan', description: 'Create or update the handoff document with tasks, files, validation commands, rollback notes, and current status.' },
    { id: 'phase_plan', title: 'Plan current phase', status: 'pending', action: 'phase_plan', description: 'Choose the next small task from the roadmap, inspect needed files, and define expected changes before editing.' },
    { id: 'execute_task', title: 'Execute task', status: 'pending', action: 'execute_task', description: 'Apply verified repo-local changes inside allowed roots. Backup or document rollback before risky refactors.' },
    { id: 'review_task', title: 'Review task', status: 'pending', action: 'review_task', description: 'Inspect changed files, command output, errors, security scan results, and acceptance criteria before continuing.' },
    { id: 'update_docs', title: 'Update handoff', status: 'pending', action: 'update_docs', description: 'Persist progress, completed tasks, next task, validation evidence, blockers, and resume instructions after each meaningful chunk.' },
    { id: 'validate', title: 'Validate', status: 'pending', action: 'validate', description: 'Run allowlisted typecheck, tests, JSON validation, package tests, security scans, and git status as applicable.' },
    { id: 'repair', title: 'Repair loop', status: 'pending', action: 'repair', description: 'Investigate failures, patch, update handoff, and repeat until validation is clean or policy blocks progress.' },
    { id: 'hardening', title: 'Harden implementation', status: 'pending', action: 'hardening', description: 'Add edge-case handling, tests, cleanup, docs, security checks, and maintainability improvements.' },
    { id: 'cleanup', title: 'Clean up', status: 'pending', action: 'cleanup', description: 'Remove temporary files inside allowed paths, simplify code, ensure docs are accurate, and preserve useful rollback notes.' },
    { id: 'git_status', title: 'Review git state', status: 'pending', action: 'git_status', description: 'Report changed and staged files. Stage explicit files only. Commit after review when enabled.' },
    { id: 'commit_review', title: 'Commit review', status: 'pending', action: 'commit_review', description: 'Prepare commit message and verify staged file list, cached diff, and validation evidence before committing.' },
    { id: 'final_handoff', title: 'Final handoff', status: 'pending', action: 'final_handoff', description: 'Summarize delivered value, validation results, changed files, risks, follow-ups, and exact resume point if unfinished.' }
  ]
}

function buildDefaultRoadmap(goal: string): AgentJobPhase[] {
  const goalSummary = goal.length > 180 ? `${goal.slice(0, 177)}...` : goal
  return [
    {
      id: 'phase-1-discovery',
      title: 'Discovery and implementation plan',
      status: 'pending',
      tasks: [
        {
          id: 'task-1-requirements-roadmap',
          title: 'Capture requirements and roadmap',
          status: 'pending',
          description: `Inspect the repo and turn the goal into a concrete implementation roadmap: ${goalSummary}`,
          acceptanceCriteria: ['Requirements, risks, phases, and validation strategy are written to the handoff.'],
          validation: ['Read relevant files', 'Create or update the handoff document']
        }
      ]
    },
    {
      id: 'phase-2-implementation',
      title: 'Implementation loop',
      status: 'pending',
      tasks: [
        {
          id: 'task-2-implement-next-slice',
          title: 'Implement the next roadmap slice',
          status: 'pending',
          description: 'Choose the next unchecked roadmap item, make a small verified change, review it, and update the handoff.',
          acceptanceCriteria: ['One meaningful roadmap slice is implemented or explicitly blocked.', 'Changed files are reviewed.'],
          validation: ['Run targeted checks for the changed area']
        },
        {
          id: 'task-3-repair-and-continue',
          title: 'Repair validation failures and continue',
          status: 'pending',
          description: 'If validation fails, repair the issue and continue with the next roadmap item without asking unless blocked by policy or confirmation.',
          acceptanceCriteria: ['Validation failures are repaired or documented as blockers.'],
          validation: ['Rerun failed validation commands']
        }
      ]
    },
    {
      id: 'phase-3-hardening-handoff',
      title: 'Hardening, cleanup, and final handoff',
      status: 'pending',
      tasks: [
        {
          id: 'task-4-final-validation',
          title: 'Run final validation and cleanup',
          status: 'pending',
          description: 'Run appropriate final validation, clean up temporary work, review git state, and prepare final handoff.',
          acceptanceCriteria: ['Validation evidence is recorded.', 'Git status and changed files are summarized.', 'Final handoff says what is complete and what remains.'],
          validation: ['Run applicable type checks/tests', 'Run git_status_short']
        }
      ]
    }
  ]
}

function isTerminalTaskStatus(status: AgentTaskStatus): boolean {
  return status === 'completed' || status === 'blocked' || status === 'failed' || status === 'skipped'
}

function clearsContinuationState(status: AgentJobStatus): boolean {
  return status === 'completed' || status === 'cancelled'
}

function normalizeTask(raw: unknown, fallbackId: string): AgentJobTask {
  const item = raw && typeof raw === 'object' ? raw as Partial<AgentJobTask> : {}
  const status: AgentTaskStatus = ['pending', 'running', 'completed', 'blocked', 'failed', 'skipped'].includes(String(item.status)) ? item.status as AgentTaskStatus : 'pending'
  return {
    id: String(item.id || fallbackId),
    title: String(item.title || fallbackId),
    status,
    description: String(item.description || ''),
    acceptanceCriteria: Array.isArray(item.acceptanceCriteria) ? item.acceptanceCriteria.filter(value => typeof value === 'string') : [],
    validation: Array.isArray(item.validation) ? item.validation.filter(value => typeof value === 'string') : [],
    completedAt: typeof item.completedAt === 'string' ? item.completedAt : undefined,
    blockedReason: typeof item.blockedReason === 'string' ? item.blockedReason : undefined
  }
}

function normalizeRoadmapPhases(raw: unknown, goal: string): AgentJobPhase[] {
  if (!Array.isArray(raw) || raw.length === 0) return buildDefaultRoadmap(goal)
  return raw.map((phase, phaseIndex) => {
    const item = phase && typeof phase === 'object' ? phase as Partial<AgentJobPhase> : {}
    const tasks = Array.isArray(item.tasks) && item.tasks.length > 0
      ? item.tasks.map((task, taskIndex) => normalizeTask(task, `task-${phaseIndex + 1}-${taskIndex + 1}`))
      : [normalizeTask({}, `task-${phaseIndex + 1}-1`)]
    const allTerminal = tasks.every(task => isTerminalTaskStatus(task.status))
    const anyBlocked = tasks.some(task => task.status === 'blocked' || task.status === 'failed')
    const status: AgentTaskStatus = anyBlocked ? 'blocked' : allTerminal ? 'completed' : item.status === 'running' ? 'running' : 'pending'
    return {
      id: String(item.id || `phase-${phaseIndex + 1}`),
      title: String(item.title || `Phase ${phaseIndex + 1}`),
      status,
      tasks
    }
  })
}

function findActiveTaskId(phases: AgentJobPhase[], requested?: string): string | undefined {
  if (requested) {
    const existing = phases.flatMap(phase => phase.tasks).find(task => task.id === requested && !isTerminalTaskStatus(task.status))
    if (existing) return existing.id
  }
  return phases.flatMap(phase => phase.tasks).find(task => !isTerminalTaskStatus(task.status))?.id
}

function countCompletedTasks(phases: AgentJobPhase[]): number {
  return phases.flatMap(phase => phase.tasks).filter(task => task.status === 'completed').length
}

function describeActiveTask(phases: AgentJobPhase[], activeTaskId?: string): string | undefined {
  if (!activeTaskId) return undefined
  for (const phase of phases) {
    const task = phase.tasks.find(item => item.id === activeTaskId)
    if (task) return `${phase.title} → ${task.title}`
  }
  return undefined
}

function buildLoopNextActions(documentationPath: string, phases: AgentJobPhase[], activeTaskId?: string): string[] {
  const activeTask = describeActiveTask(phases, activeTaskId)
  if (!activeTask) {
    return [
      'All roadmap tasks are terminal. Run final validation, update the handoff, review git status, and mark the job completed.',
      `Update ${documentationPath} with final validation evidence and remaining follow-ups.`
    ]
  }
  return [
    `Continue active roadmap task: ${activeTask}.`,
    'Inspect only the files needed for this task, make the smallest verified change, then review the diff.',
    `Update ${documentationPath} after the task with completed work, validation evidence, blockers, rollback notes, and the next active task.`,
    'Continue to the next pending task until the roadmap is complete, blocked, failed, or confirmation is required.'
  ]
}

function ensureJobStoreDir(): void {
  fs.mkdirSync(path.dirname(JOB_STORE_PATH), { recursive: true })
}

function coerceJob(raw: unknown): AgentJob | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Partial<AgentJob>
  if (!item.id || !item.sourceId || !item.goal || !item.createdAt) return null
  const documentationPath = normalizeDocumentationPath(item.documentationPath)
  const roadmapPhases = normalizeRoadmapPhases(item.roadmapPhases, String(item.goal))
  const status = item.status || 'running'
  const continuationCleared = clearsContinuationState(status)
  const rawGoalContext = item.goalContext && typeof item.goalContext === 'object' ? item.goalContext as Record<string, unknown> : undefined
  const normalizedContinuation = rawGoalContext?.continuation
    ? normalizeFollowUpContext(rawGoalContext.continuation, String(item.sourceId))
    : undefined
  const continuation = normalizedContinuation?.ok === true ? normalizedContinuation.context : undefined
  const activeTaskId = continuationCleared ? undefined : findActiveTaskId(roadmapPhases, item.activeTaskId)
  const completedTaskCount = countCompletedTasks(roadmapPhases)
  return {
    runVersion: WORKBENCH_RUN_SCHEMA_VERSION,
    id: String(item.id),
    sourceId: String(item.sourceId),
    originRequestId: typeof item.originRequestId === 'string' ? item.originRequestId : undefined,
    goal: String(item.goal),
    goalContext: item.goalContext && typeof item.goalContext === 'object'
      ? {
          scope: Array.isArray(item.goalContext.scope) ? item.goalContext.scope.filter(value => typeof value === 'string').slice(0, 20) : [],
          knownFiles: Array.isArray(item.goalContext.knownFiles) ? item.goalContext.knownFiles.filter(value => typeof value === 'string').slice(0, 20) : [],
          ...(continuation ? { continuation } : {})
        }
      : undefined,
    mode: 'repo_agent',
    planVersion: Math.max(1, Number(item.planVersion || 1)),
    startingCommit: typeof item.startingCommit === 'string' ? item.startingCommit : undefined,
    currentCommit: typeof item.currentCommit === 'string' ? item.currentCommit : undefined,
    pushAuthority: item.pushAuthority && typeof item.pushAuthority === 'object'
      && typeof item.pushAuthority.remote === 'string'
      && typeof item.pushAuthority.branch === 'string'
      && typeof item.pushAuthority.localBranch === 'string'
      && /^[0-9a-f]{64}$/i.test(String(item.pushAuthority.remoteUrlSha256 || ''))
      ? {
          remote: item.pushAuthority.remote,
          branch: item.pushAuthority.branch,
          localBranch: item.pushAuthority.localBranch,
          remoteUrlSha256: item.pushAuthority.remoteUrlSha256
        }
      : undefined,
    pushDelivery: item.pushDelivery && typeof item.pushDelivery === 'object'
      && ['pushed', 'already_current', 'failed'].includes(String(item.pushDelivery.status))
      && typeof item.pushDelivery.remote === 'string'
      && typeof item.pushDelivery.branch === 'string'
      && typeof item.pushDelivery.commitHash === 'string'
      && typeof item.pushDelivery.completedAt === 'string'
      ? {
          status: item.pushDelivery.status,
          remote: item.pushDelivery.remote,
          branch: item.pushDelivery.branch,
          commitHash: item.pushDelivery.commitHash,
          completedAt: item.pushDelivery.completedAt,
          message: typeof item.pushDelivery.message === 'string' ? item.pushDelivery.message : undefined
        }
      : undefined,
    completedPacketIds: Array.isArray(item.completedPacketIds) ? item.completedPacketIds.filter(value => typeof value === 'string') : [],
    resumeState: {
      nextTaskId: continuationCleared ? undefined : typeof item.resumeState?.nextTaskId === 'string' ? item.resumeState.nextTaskId : activeTaskId,
      nextFiles: continuationCleared ? [] : Array.isArray(item.resumeState?.nextFiles) ? item.resumeState.nextFiles.filter(value => typeof value === 'string') : [],
      nextSymbols: continuationCleared ? [] : Array.isArray(item.resumeState?.nextSymbols) ? item.resumeState.nextSymbols.filter(value => typeof value === 'string') : [],
      instructions: continuationCleared ? [] : Array.isArray(item.resumeState?.instructions) ? item.resumeState.instructions.filter(value => typeof value === 'string') : buildResumeInstructions(documentationPath)
    },
    metrics: {
      completedPackets: Math.max(0, Number(item.metrics?.completedPackets || 0)),
      failedPackets: Math.max(0, Number(item.metrics?.failedPackets || 0)),
      repairAttempts: Math.max(0, Number(item.metrics?.repairAttempts || 0)),
      userSupervisionEvents: Math.max(0, Number(item.metrics?.userSupervisionEvents || 0))
    },
    executionBudget: normalizeRunExecutionBudget(item.executionBudget, String(item.createdAt)),
    status,
    createdAt: String(item.createdAt),
    updatedAt: String(item.updatedAt || item.createdAt),
    maxIterations: Math.min(MAX_ITERATIONS, Math.max(1, Number(item.maxIterations || 12))),
    currentIteration: Math.max(0, Number(item.currentIteration || 0)),
    autonomyLevel: item.autonomyLevel === 'supervised' ? 'supervised' : 'hands_off_safe',
    documentationPath,
    reviewEveryStep: item.reviewEveryStep !== false,
    // Older records defaulted autoCommit to true, so their boolean alone is
    // not proof that the goal explicitly authorized Git delivery. Downgrade
    // those records once, then persist the normalized false authority.
    gitAuthorityExplicit: true,
    autoCommit: item.gitAuthorityExplicit === true && item.autoCommit === true,
    autoPush: item.gitAuthorityExplicit === true && item.autoPush === true,
    requiresConfirmation: item.status === 'needs_confirmation' || item.requiresConfirmation === true,
    confirmationReason: item.status === 'needs_confirmation' || item.requiresConfirmation === true ? item.confirmationReason : undefined,
    blockedReason: typeof item.blockedReason === 'string' ? item.blockedReason : undefined,
    blockedDisposition: item.blockedDisposition === 'resumable' || item.blockedDisposition === 'historical' ? item.blockedDisposition : undefined,
    pausedDisposition: item.pausedDisposition === 'resumable' || item.pausedDisposition === 'historical' ? item.pausedDisposition : undefined,
    steps: Array.isArray(item.steps) && item.steps.length > 0 ? item.steps : buildSteps(),
    roadmapPhases,
    activeTaskId,
    completedTaskCount,
    lastAcceptedTaskDelta: Math.max(0, Math.floor(Number(item.lastAcceptedTaskDelta || 0))),
    nextActions: continuationCleared
      ? []
      : Array.isArray(item.nextActions)
        ? item.nextActions
        : buildLoopNextActions(documentationPath, roadmapPhases, activeTaskId),
    summary: item.summary || 'Sequential job loaded from persistent roadmap state. Continue the active task, update the handoff, validate, repair, commit, and advance until the bounded batch is complete or blocked.',
    handoffPath: item.handoffPath || documentationPath,
    resumeInstructions: continuationCleared
      ? []
      : Array.isArray(item.resumeInstructions)
        ? item.resumeInstructions
        : buildResumeInstructions(documentationPath),
    fallbackPrompt: item.fallbackPrompt,
    lastKnownGitStatus: item.lastKnownGitStatus,
    compiledPlan: normalizeCompiledRunPlan(item.compiledPlan),
    resumeProjection: item.resumeProjection && typeof item.resumeProjection === 'object' ? item.resumeProjection as ResumeProjection : undefined,
    handoffProjection: item.handoffProjection && typeof item.handoffProjection === 'object' ? item.handoffProjection as HandoffProjection : undefined
  }
}

function fileSignature(filePath: string): string | undefined {
  try {
    const stat = fs.statSync(filePath)
    return `${stat.mtimeMs}:${stat.size}`
  } catch {
    return undefined
  }
}

function jobsFileSignature(): string {
  return `${fileSignature(JOB_STORE_PATH) || 'missing'}|${fileSignature(BOUNDED_JOB_STORE_PATH) || 'missing'}`
}

function readPersistedJobs(filePath: string): unknown[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { jobs?: unknown[] }
    return Array.isArray(parsed.jobs) ? parsed.jobs : []
  } catch {
    return []
  }
}

function loadJobsFromDisk(): void {
  const signature = jobsFileSignature()
  if (signature === loadedJobsFileSignature) return
  jobs.clear()
  const mainJobs = readPersistedJobs(JOB_STORE_PATH)
  const boundedJobs = readPersistedJobs(BOUNDED_JOB_STORE_PATH)
  const persistedJobs = [...mainJobs, ...boundedJobs]
  const requiresGitAuthorityMigration = persistedJobs.some(raw => {
    if (!raw || typeof raw !== 'object') return false
    const item = raw as Record<string, unknown>
    return item.gitAuthorityExplicit !== true
  })
  legacyBoundedJobsInMainStore = mainJobs.some(raw => {
    const job = coerceJob(raw)
    return job ? isBoundedWorkbenchActionRun(job) : false
  })
  for (const raw of persistedJobs) {
    const job = coerceJob(raw)
    if (job) jobs.set(job.id, job)
  }
  loadedJobsFileSignature = signature
  // Old records may contain autoCommit=true from the former permissive
  // default. Persist their fail-closed normalized form immediately so a
  // later process running older code cannot revive that implicit authority.
  if (requiresGitAuthorityMigration) persistJobs()
}

function writePersistedJobs(filePath: string, records: AgentJob[]): void {
  ensureJobStoreDir()
  const payload = {
    version: 2,
    runSchemaVersion: WORKBENCH_RUN_SCHEMA_VERSION,
    updatedAt: new Date().toISOString(),
    jobs: records.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
  }
  const temporaryPath = `${filePath}.tmp`
  fs.writeFileSync(temporaryPath, JSON.stringify(payload), 'utf8')
  fs.renameSync(temporaryPath, filePath)
}

function persistJobs(): void {
  // Preserve bounded jobs during the one-time migration from the historical
  // mixed store, or if the bounded store was removed/corrupted externally.
  if (legacyBoundedJobsInMainStore || fileSignature(BOUNDED_JOB_STORE_PATH) === undefined) {
    prunePersistedBoundedTerminalRuns()
    writePersistedJobs(BOUNDED_JOB_STORE_PATH, Array.from(jobs.values()).filter(job => isBoundedWorkbenchActionRun(job)))
  }
  writePersistedJobs(JOB_STORE_PATH, Array.from(jobs.values()).filter(job => !isBoundedWorkbenchActionRun(job)))
  legacyBoundedJobsInMainStore = false
  loadedJobsFileSignature = jobsFileSignature()
}

function persistBoundedJobs(): void {
  prunePersistedBoundedTerminalRuns()
  writePersistedJobs(BOUNDED_JOB_STORE_PATH, Array.from(jobs.values()).filter(job => isBoundedWorkbenchActionRun(job)))
  // Migrate the historical mixed store once. Subsequent read-only Action
  // transitions touch only bounded-action-runs.json and never serialize the
  // larger owner-created run history.
  if (legacyBoundedJobsInMainStore) {
    writePersistedJobs(JOB_STORE_PATH, Array.from(jobs.values()).filter(job => !isBoundedWorkbenchActionRun(job)))
    legacyBoundedJobsInMainStore = false
  }
  loadedJobsFileSignature = jobsFileSignature()
}

function prunePersistedBoundedTerminalRuns(nowMs = Date.now()): void {
  const terminal = Array.from(jobs.values())
    .filter(job => isBoundedWorkbenchActionRun(job) && ['completed', 'failed', 'cancelled'].includes(job.status))
    .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt) || right.id.localeCompare(left.id))
  const retained = new Set(terminal
    .filter(job => nowMs - Date.parse(job.updatedAt) <= COMPLETED_RUN_PROJECTION_RETENTION_MS)
    .slice(0, MAX_PERSISTED_BOUNDED_TERMINAL_RUNS)
    .map(job => job.id))
  for (const job of terminal) {
    if (!retained.has(job.id)) jobs.delete(job.id)
  }
}

function requireWorkbenchRunSession(job: AgentJob, session?: WorkbenchSessionStoreOptions): void {
  const synchronized = synchronizeWorkbenchRunSession(job, session)
  if (synchronized.ok === true) return

  throw new Error(`Workbench run session synchronization failed: ${synchronized.code}: ${synchronized.message}`)
}

function persistJobTransition(previous: AgentJob | undefined, next: AgentJob, session?: WorkbenchSessionStoreOptions): void {
  jobs.set(next.id, next)
  const persist = isBoundedWorkbenchActionRun(next) || (previous ? isBoundedWorkbenchActionRun(previous) : false)
    ? persistBoundedJobs
    : persistJobs
  try {
    persist()
    requireWorkbenchRunSession(next, session)
    return
  } catch (error) {
    if (previous) jobs.set(previous.id, previous)
    else jobs.delete(next.id)
    try {
      persist()
    } catch {
      // Keep the original transition failure; the in-memory snapshot is already restored.
    }
    throw error
  }
}

function buildResumeInstructions(documentationPath: string): string[] {
  return [
    `Read ${documentationPath} first; treat it as the resume handoff and current source of truth.`,
    'Verify the locked sourceId before inspecting, writing, or running commands.',
    'Run git_status_short and inspect changed files before continuing.',
    'Continue with the next unchecked task, then update the handoff after each meaningful chunk.',
    'After validation passes, stage explicit changed files and commit with a clear message.',
    'Push only if the user explicitly asks for a push.',
    'Stop only for blocked/no-access paths, failed validation that needs user choice, or protected destructive operations.'
  ]
}

function buildFallbackPrompt(job: Pick<AgentJob, 'sourceId' | 'goal' | 'goalContext' | 'documentationPath' | 'handoffPath' | 'summary' | 'blockedReason' | 'confirmationReason' | 'lastKnownGitStatus' | 'roadmapPhases' | 'activeTaskId' | 'completedTaskCount'>): string {
  const activeTask = describeActiveTask(job.roadmapPhases, job.activeTaskId) || 'none'
  const totalTasks = job.roadmapPhases.flatMap(phase => phase.tasks).filter(task => task.status !== 'skipped').length
  return [
    'You are continuing a BuildFlow sequential job directly inside the local repo.',
    '',
    `Source ID: ${job.sourceId}`,
    `Goal: ${job.goal}`,
    job.goalContext?.knownFiles?.length ? `Explicit repository context (read first, still subject to normal policy): ${job.goalContext.knownFiles.join(', ')}` : undefined,
    job.goalContext?.scope?.length ? `Bounded repository scope: ${job.goalContext.scope.join(', ')}` : undefined,
    job.goalContext?.continuation ? `Previous result summary (context only; this is a new authorized run): ${job.goalContext.continuation.summary}` : undefined,
    job.goalContext?.continuation?.previousGoal ? `Previous goal for continuity: ${job.goalContext.continuation.previousGoal}` : undefined,
    job.goalContext?.continuation?.changedFiles?.length ? `Files changed by the previous result (inspect current state before editing): ${job.goalContext.continuation.changedFiles.join(', ')}` : undefined,
    job.goalContext?.continuation?.validation?.length ? `Previous validation evidence: ${job.goalContext.continuation.validation.map(item => `${item.commandKind} ${item.status}`).join(', ')}` : undefined,
    job.goalContext?.continuation?.taskHistory?.length ? `Relevant previous task history: ${job.goalContext.continuation.taskHistory.join(' | ')}` : undefined,
    `Handoff path: ${job.handoffPath || job.documentationPath}`,
    `Current summary: ${job.summary || 'No summary recorded.'}`,
    `Roadmap progress: ${job.completedTaskCount}/${totalTasks} tasks completed.`,
    `Active task: ${activeTask}`,
    job.blockedReason ? `Blocked reason: ${job.blockedReason}` : undefined,
    job.confirmationReason ? `Confirmation reason: ${job.confirmationReason}` : undefined,
    job.lastKnownGitStatus ? `Last known git status:\n${job.lastKnownGitStatus}` : undefined,
    '',
    'Instructions:',
      '1. Read the handoff path first and treat it as the resume state.',
      '2. Verify the current repo, branch, and git status before editing.',
      '3. Continue with the next unfinished task from the handoff.',
      '4. Keep all changes source-relative and do not expose secrets.',
      '5. Update the handoff after each meaningful chunk with completed work, validation evidence, next task, blockers, and resume notes.',
      '6. Run the relevant tests/validation, repair failures, and continue until the goal is complete or a hard no-access boundary is reached.',
      '7. If the work is correct and validated, stage explicit files only and write a clear commit message.',
      '8. Push only if the user explicitly asks for a push.',
      '9. Do not force-push.'
  ].filter(Boolean).join('\n')
}

loadJobsFromDisk()

export function startAgentJob(params: { sourceId: string; goal: string; goalContext?: WorkbenchGoalContext; requestId?: string; maxIterations?: number; autonomyLevel?: AgentAutonomyLevel; documentationPath?: string; reviewEveryStep?: boolean; autoCommit?: boolean; autoPush?: boolean; startingCommit?: string; pushAuthority?: WorkbenchRunPushAuthority; executionBudget?: RunExecutionBudgetLimits; roadmapPhases?: AgentJobPhase[]; session?: WorkbenchSessionStoreOptions }): AgentJob {
  const sourceId = String(params.sourceId || '').trim()
  if (!sourceId) throw new Error('sourceId is required')
  const goal = sanitizeGoal(params.goal)
  const autonomyLevel: AgentAutonomyLevel = params.autonomyLevel === 'supervised' ? 'supervised' : 'hands_off_safe'
  const documentationPath = normalizeDocumentationPath(params.documentationPath)
  const now = new Date().toISOString()
  const resumeInstructions = buildResumeInstructions(documentationPath)
  if (params.roadmapPhases) validateRoadmapInput(params.roadmapPhases)
  const roadmapPhases = params.roadmapPhases
    ? normalizeRoadmapPhases(params.roadmapPhases, goal)
    : buildDefaultRoadmap(goal)
  const activeTaskId = findActiveTaskId(roadmapPhases)
  const completedTaskCount = countCompletedTasks(roadmapPhases)
  const job: AgentJob = {
    runVersion: WORKBENCH_RUN_SCHEMA_VERSION,
    id: `agent-${crypto.randomUUID()}`,
    sourceId,
    originRequestId: params.requestId,
    goal,
    goalContext: params.goalContext,
    mode: 'repo_agent',
    planVersion: 1,
    startingCommit: params.startingCommit,
    currentCommit: undefined,
    pushAuthority: params.pushAuthority,
    pushDelivery: undefined,
    completedPacketIds: [],
    resumeState: {
      nextTaskId: activeTaskId,
      nextFiles: [],
      nextSymbols: [],
      instructions: resumeInstructions
    },
    metrics: {
      completedPackets: 0,
      failedPackets: 0,
      repairAttempts: 0,
      userSupervisionEvents: 0
    },
    executionBudget: createRunExecutionBudget(params.executionBudget, now),
    status: 'running',
    createdAt: now,
    updatedAt: now,
    maxIterations: Math.min(MAX_ITERATIONS, Math.max(1, params.maxIterations || 20)),
    currentIteration: 0,
    autonomyLevel,
    documentationPath,
    reviewEveryStep: params.reviewEveryStep !== false,
    gitAuthorityExplicit: true,
    autoCommit: params.autoCommit === true,
    autoPush: params.autoPush === true && Boolean(params.pushAuthority),
    requiresConfirmation: false,
    confirmationReason: undefined,
    steps: buildSteps(),
    roadmapPhases,
    activeTaskId,
    completedTaskCount,
    lastAcceptedTaskDelta: 0,
    nextActions: buildLoopNextActions(documentationPath, roadmapPhases, activeTaskId),
    summary: 'Sequential job started with persistent roadmap state. Continue the active task, update the handoff, validate, repair, and commit task-by-task until the bounded batch is complete or a hard blocker is reached.',
    handoffPath: documentationPath,
    resumeInstructions
  }
  job.resumeProjection = buildResumeProjection({ run: job })
  persistJobTransition(undefined, job, params.session)
  return job
}

export function getAgentJob(jobId: string): AgentJob | undefined {
  loadJobsFromDisk()
  return jobs.get(jobId)
}

export type AgentJobUpdate = Partial<Pick<AgentJob,
  | 'status'
  | 'currentIteration'
  | 'blockedReason'
  | 'blockedDisposition'
  | 'pausedDisposition'
  | 'requiresConfirmation'
  | 'confirmationReason'
  | 'nextActions'
  | 'summary'
  | 'lastKnownGitStatus'
  | 'roadmapPhases'
  | 'activeTaskId'
  | 'completedTaskCount'
  | 'lastAcceptedTaskDelta'
  | 'planVersion'
  | 'startingCommit'
  | 'currentCommit'
  | 'pushAuthority'
  | 'pushDelivery'
  | 'activePacketId'
  | 'completedPacketIds'
  | 'resumeState'
  | 'metrics'
>> & {
  executionBudget?: RunExecutionBudgetLimits
  compiledPlan?: CompiledRunPlan | null
}

export function updateAgentJob(jobId: string, patch: AgentJobUpdate): AgentJob {
  const job = getAgentJob(jobId)
  if (!job) throw new Error(`Agent job not found: ${jobId}`)
  const roadmapPhases = normalizeRoadmapPhases(patch.roadmapPhases || job.roadmapPhases, job.goal)
  let status = patch.status || job.status
  const continuationCleared = clearsContinuationState(status)
  const activeTaskCleared = Object.prototype.hasOwnProperty.call(patch, 'activeTaskId') && patch.activeTaskId === undefined
  const requestedActiveTaskId = Object.prototype.hasOwnProperty.call(patch, 'activeTaskId') ? patch.activeTaskId : job.activeTaskId
  const activeTaskId = continuationCleared || activeTaskCleared ? undefined : findActiveTaskId(roadmapPhases, requestedActiveTaskId)
  const completedTaskCount = countCompletedTasks(roadmapPhases)
  const resumeInstructions = continuationCleared
    ? []
    : job.resumeInstructions && job.resumeInstructions.length > 0
      ? job.resumeInstructions
      : buildResumeInstructions(job.documentationPath)
  const completedPacketIds = Array.from(new Set((patch.completedPacketIds || job.completedPacketIds).filter(Boolean)))
  const resumeState: WorkbenchRunResumeState = continuationCleared
    ? { nextTaskId: undefined, nextFiles: [], nextSymbols: [], instructions: [] }
    : {
        nextTaskId: patch.resumeState?.nextTaskId || activeTaskId,
        nextFiles: Array.from(new Set(patch.resumeState?.nextFiles || job.resumeState.nextFiles)),
        nextSymbols: Array.from(new Set(patch.resumeState?.nextSymbols || job.resumeState.nextSymbols)),
        instructions: patch.resumeState?.instructions?.length
          ? patch.resumeState.instructions
          : job.resumeState.instructions.length > 0
            ? job.resumeState.instructions
            : resumeInstructions
      }
  if (activeTaskCleared) resumeState.nextTaskId = undefined
  const metrics: WorkbenchRunMetrics = {
    completedPackets: Math.max(job.metrics.completedPackets, completedPacketIds.length, Number(patch.metrics?.completedPackets ?? 0)),
    failedPackets: Math.max(job.metrics.failedPackets, Number(patch.metrics?.failedPackets ?? 0)),
    repairAttempts: Math.max(job.metrics.repairAttempts, Number(patch.metrics?.repairAttempts ?? 0)),
    userSupervisionEvents: Math.max(job.metrics.userSupervisionEvents, Number(patch.metrics?.userSupervisionEvents ?? 0))
  }
  const updatedAt = new Date().toISOString()
  let executionBudget = patch.executionBudget
    ? narrowRunExecutionBudget(job.executionBudget, patch.executionBudget, updatedAt)
    : job.executionBudget
  executionBudget = synchronizeRunRepairAttempts(executionBudget, metrics.repairAttempts, updatedAt)
  if (executionBudget.exhausted && (status === 'running' || status === 'queued')) status = 'paused'
  const budgetReason = executionBudget.exhausted && executionBudget.reasonCode
    ? `Run budget exhausted: ${executionBudget.reasonCode}`
    : undefined
  const compiledPlan = patch.compiledPlan === null
    ? undefined
    : normalizeCompiledRunPlan(patch.compiledPlan || job.compiledPlan)
  const patchWithoutCompiledPlan = { ...patch }
  delete patchWithoutCompiledPlan.compiledPlan
  const base: AgentJob = {
    ...job,
    ...patchWithoutCompiledPlan,
    runVersion: WORKBENCH_RUN_SCHEMA_VERSION,
    planVersion: Math.max(job.planVersion, Number(patch.planVersion || job.planVersion)),
    completedPacketIds,
    resumeState,
    metrics,
    executionBudget,
    status,
    blockedReason: budgetReason || (Object.prototype.hasOwnProperty.call(patch, 'blockedReason') ? patch.blockedReason : job.blockedReason),
    blockedDisposition: status === 'blocked'
      ? Object.prototype.hasOwnProperty.call(patch, 'blockedDisposition')
        ? patch.blockedDisposition
        : job.blockedDisposition
      : undefined,
    pausedDisposition: status === 'paused'
      ? Object.prototype.hasOwnProperty.call(patch, 'pausedDisposition')
        ? patch.pausedDisposition
        : job.pausedDisposition
      : undefined,
    roadmapPhases,
    activeTaskId,
    completedTaskCount,
    lastAcceptedTaskDelta: Math.max(0, Math.floor(Number(patch.lastAcceptedTaskDelta ?? job.lastAcceptedTaskDelta ?? 0))),
    nextActions: Array.isArray(patch.nextActions)
      ? patch.nextActions
      : budgetReason
        ? [budgetReason]
        : continuationCleared
          ? []
          : buildLoopNextActions(job.documentationPath, roadmapPhases, activeTaskId),
    updatedAt,
    resumeInstructions,
    handoffPath: job.handoffPath || job.documentationPath,
    compiledPlan
  }
  const shouldRefreshFallback = base.status === 'blocked' || base.status === 'failed' || base.status === 'needs_confirmation' || Boolean(base.blockedReason || base.confirmationReason)
  const updated: AgentJob = {
    ...base,
    fallbackPrompt: shouldRefreshFallback ? buildFallbackPrompt(base) : base.fallbackPrompt
  }
  const resumeProjection = buildResumeProjection({ run: updated })
  const transition = classifyHandoffTransition(job.resumeProjection, resumeProjection)
  const updatedWithContinuity: AgentJob = {
    ...updated,
    resumeProjection,
    ...(transition
      ? { handoffProjection: buildHandoffProjection({ transition, projection: resumeProjection }) }
      : job.handoffProjection
        ? { handoffProjection: job.handoffProjection }
        : {})
  }
  persistJobTransition(job, updatedWithContinuity)
  return updatedWithContinuity
}

function persistResumeProjectionRepair(run: AgentJob, projection: ResumeProjection): AgentJob {
  const transition = classifyHandoffTransition(run.resumeProjection, projection)
  const repaired: AgentJob = {
    ...run,
    resumeProjection: projection,
    ...(transition ? { handoffProjection: buildHandoffProjection({ transition, projection }) } : {})
  }
  persistJobTransition(run, repaired)
  return repaired
}

export type WorkbenchRunBudgetDecision = {
  allowed: boolean
  reasonCode?: RunExecutionBudget['reasonCode']
  advisoryTargetReached: boolean
  run: AgentJob
}

function persistRunBudgetState(job: AgentJob, budget: RunExecutionBudget, reasonCode?: RunExecutionBudget['reasonCode']): AgentJob {
  const shouldPause = Boolean(reasonCode) && (job.status === 'running' || job.status === 'queued')
  const blockedReason = reasonCode ? `Run budget exhausted: ${reasonCode}` : job.blockedReason
  const updated: AgentJob = {
    ...job,
    executionBudget: budget,
    status: shouldPause ? 'paused' : job.status,
    blockedReason,
    nextActions: reasonCode ? [blockedReason!] : job.nextActions,
    updatedAt: new Date().toISOString()
  }
  persistJobTransition(job, updated)
  if (reasonCode && job.blockedReason !== blockedReason) {
    appendAgentEvent({
      jobId: updated.id,
      sourceId: updated.sourceId,
      type: 'job_blocked',
      activityKind: 'run_blocked',
      message: blockedReason!,
      status: updated.status
    })
  }
  return updated
}

export function evaluateWorkbenchRunBudget(params: {
  runId: string
  now: string
  operation?: 'continue' | 'repair'
  roadmapProgressDelta?: number
}): WorkbenchRunBudgetDecision {
  const job = getAgentJob(params.runId)
  if (!job) throw new Error(`Agent job not found: ${params.runId}`)
  const evaluation = evaluateRunExecutionBudget(job.executionBudget, {
    now: params.now,
    operation: params.operation,
    roadmapProgressDelta: params.roadmapProgressDelta
  })
  const run = evaluation.exhausted
    ? persistRunBudgetState(job, evaluation.budget, evaluation.reasonCode)
    : job
  return {
    allowed: !evaluation.exhausted,
    reasonCode: evaluation.reasonCode,
    advisoryTargetReached: evaluation.advisoryTargetReached,
    run
  }
}

export function recordWorkbenchRunRepairAttempt(runId: string, now: string): AgentJob {
  const job = getAgentJob(runId)
  if (!job) throw new Error(`Agent job not found: ${runId}`)
  const budget = consumeRunRepairAttempt(job.executionBudget, now)
  const metrics = {
    ...job.metrics,
    repairAttempts: Math.max(job.metrics.repairAttempts, budget.consumedRepairAttempts)
  }
  const updated: AgentJob = { ...job, executionBudget: budget, metrics, updatedAt: new Date().toISOString() }
  persistJobTransition(job, updated)
  return updated
}

function recordWorkbenchRunPacketCycle(runId: string, packetId: string, now: string): AgentJob {
  const job = getAgentJob(runId)
  if (!job) throw new Error(`Agent job not found: ${runId}`)
  const budget = consumeRunPacketCycle(job.executionBudget, packetId, now)
  return persistRunBudgetState(job, budget, budget.reasonCode)
}

export function advanceWorkbenchRunAfterPacket(params: {
  runId: string
  taskId: string
  packetId: string
  commitHash?: string
}): AgentJob {
  const job = getAgentJob(params.runId)
  if (!job) throw new Error(`Agent job not found: ${params.runId}`)

  const completedAt = new Date().toISOString()
  let matchedTask = false
  let newlyAcceptedTaskCount = 0
  const roadmapPhases = job.roadmapPhases.map(phase => ({
    ...phase,
    tasks: phase.tasks.map(task => {
      if (task.id !== params.taskId) return task
      matchedTask = true
      if (task.status !== 'completed' && task.status !== 'skipped') newlyAcceptedTaskCount = 1
      return {
        ...task,
        status: 'completed' as const,
        completedAt,
        blockedReason: undefined
      }
    })
  }))
  if (!matchedTask) throw new Error(`Run task not found: ${params.taskId}`)

  const initiallyNormalized = normalizeRoadmapPhases(roadmapPhases, job.goal)
  const nextTaskId = findActiveTaskId(initiallyNormalized)
  const normalized = normalizeRoadmapPhases(initiallyNormalized.map(phase => ({
    ...phase,
    tasks: phase.tasks.map(task => task.id === nextTaskId && task.status === 'pending'
      ? { ...task, status: 'running' as const }
      : task)
  })), job.goal)
  const allTasks = normalized.flatMap(phase => phase.tasks)
  const hasFailedTask = allTasks.some(task => task.status === 'failed')
  const hasBlockedTask = allTasks.some(task => task.status === 'blocked')
  const allComplete = allTasks.every(task => task.status === 'completed' || task.status === 'skipped')
  const status: AgentJobStatus = hasFailedTask ? 'failed' : hasBlockedTask ? 'blocked' : allComplete ? 'completed' : 'running'
  const nextActions = status === 'completed'
    ? ['Run final handoff review and inspect repository status.']
    : nextTaskId
      ? [`Continue roadmap task ${nextTaskId}.`]
      : []

  updateAgentJob(params.runId, {
    roadmapPhases: normalized,
    activeTaskId: nextTaskId,
    lastAcceptedTaskDelta: newlyAcceptedTaskCount,
    currentIteration: Math.min(job.maxIterations, job.currentIteration + 1),
    completedPacketIds: Array.from(new Set([...job.completedPacketIds, params.packetId])),
    currentCommit: params.commitHash || job.currentCommit,
    status,
    blockedDisposition: status === 'blocked' ? 'resumable' : undefined,
    blockedReason: hasBlockedTask ? 'One or more roadmap tasks are blocked.' : undefined,
    nextActions,
    resumeState: {
      nextTaskId,
      nextFiles: [],
      nextSymbols: [],
      instructions: status === 'completed'
        ? ['Review final validation evidence, update the handoff, and inspect git status.']
        : nextTaskId
          ? [`Resume with roadmap task ${nextTaskId}.`]
          : []
    },
    metrics: {
      ...job.metrics,
      completedPackets: Array.from(new Set([...job.completedPacketIds, params.packetId])).length
    },
    summary: status === 'completed'
      ? `Packet ${params.packetId} completed task ${params.taskId}; all roadmap tasks are complete.`
      : `Packet ${params.packetId} completed task ${params.taskId}; next task is ${nextTaskId}.`
  })

  const persisted = getAgentJob(params.runId)
  if (!persisted) throw new Error(`Agent job not found after roadmap advancement: ${params.runId}`)
  const persistedTasks = persisted.roadmapPhases.flatMap(phase => phase.tasks)
  const activeTasks = persistedTasks.filter(task => task.status !== 'skipped')
  const completedTasks = activeTasks.filter(task => task.status === 'completed').length
  const totalTasks = activeTasks.length
  const percent = boundedPercent(completedTasks, totalTasks)

  if (newlyAcceptedTaskCount > 0) {
    appendAgentEvent({
      jobId: persisted.id,
      sourceId: persisted.sourceId,
      type: 'packet_completed',
      activityKind: 'task_completed',
      message: `Task completed: ${params.taskId}`,
      taskId: params.taskId,
      packetId: params.packetId,
      status: 'completed'
    })
  }

  appendAgentEvent({
    jobId: persisted.id,
    sourceId: persisted.sourceId,
    type: 'packet_completed',
    activityKind: 'run_progress',
    message: `Run progress: ${completedTasks}/${totalTasks} tasks complete`,
    taskId: params.taskId,
    packetId: params.packetId,
    status: persisted.status,
    progress: {
      completed: completedTasks,
      total: totalTasks,
      percent,
      confidence: 'exact'
    }
  })

  if (persisted.status === 'completed' || persisted.status === 'blocked' || persisted.status === 'failed') {
    appendAgentEvent({
      jobId: persisted.id,
      sourceId: persisted.sourceId,
      type: persisted.status === 'completed' ? 'job_completed' : persisted.status === 'blocked' ? 'job_blocked' : 'job_failed',
      activityKind: persisted.status === 'completed' ? 'run_completed' : persisted.status === 'blocked' ? 'run_blocked' : 'run_failed',
      message: persisted.status === 'completed'
        ? `Workbench run completed after task ${params.taskId}`
        : persisted.blockedReason || persisted.summary,
      taskId: params.taskId,
      packetId: params.packetId,
      status: persisted.status
    })
  }

  return recordWorkbenchRunPacketCycle(params.runId, params.packetId, completedAt)
}

export function listAgentJobs(): AgentJob[] {
  loadJobsFromDisk()
  return Array.from(jobs.values()).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}

const LIVE_BLOCKED_PACKET_STATUSES = new Set(['queued', 'running', 'paused'])
const BLOCKED_EXECUTION_EVIDENCE = new Set([
  'command_started', 'command_completed', 'command_failed',
  'validation_started', 'validation_completed', 'validation_failed',
  'packet_claimed', 'packet_started', 'packet_resumed', 'packet_lease_renewed',
  'file_read', 'file_changed', 'diff_ready', 'task_step_failed'
])

function hasLiveBlockedPacket(job: AgentJob): boolean {
  if (!job.activePacketId) return false
  const packet = getWorkbenchPacketRecord(job.activePacketId)
  if (!packet || packet.packet.runId !== job.id || packet.packet.sourceId !== job.sourceId) return false
  if (!LIVE_BLOCKED_PACKET_STATUSES.has(packet.status)) return false
  if (packet.status !== 'running') return true
  const expiresAt = Date.parse(packet.leaseExpiresAt || '')
  return Boolean(packet.leaseToken && Number.isFinite(expiresAt) && expiresAt > Date.now())
}

function hasBlockedExecutionEvidence(job: AgentJob): boolean {
  if (job.currentIteration > 0 || job.completedPacketIds.length > 0 || job.metrics.completedPackets > 0) return true
  if (job.roadmapPhases.some(phase => phase.tasks.some(task => task.status === 'blocked' || task.status === 'failed'))) return true
  return listAgentEvents({ jobId: job.id, limit: 25 }).events.some(event => BLOCKED_EXECUTION_EVIDENCE.has(event.type))
}

/** A blocked run is active only when it has explicit or persisted continuation evidence. */
export function isBlockedWorkbenchRunResumable(job: AgentJob): boolean {
  if (job.status !== 'blocked') return false
  if (job.blockedDisposition === 'historical') return false
  if (job.blockedDisposition === 'resumable') return true
  const session = getWorkbenchSession(workbenchSessionIdForRun(job.id))
  const sessionStillBound = session && !('ok' in session)
    && (session.status === 'active' || session.status === 'paused')
    && session.activeRunId === job.id
  return Boolean(hasLiveBlockedPacket(job) || sessionStillBound || hasBlockedExecutionEvidence(job))
}

export function isPausedWorkbenchRunResumable(job: AgentJob): boolean {
  if (job.status !== 'paused') return false
  if (job.pausedDisposition === 'historical') return false
  if (job.pausedDisposition === 'resumable') return true
  if (job.blockedReason?.startsWith('Run budget exhausted:') || isReconciledStaleWorkbenchRun(job)) return false
  return Boolean(hasLiveBlockedPacket(job) || hasBlockedExecutionEvidence(job))
}

function reconcileHistoricalBlockedWorkbenchRun(job: AgentJob): AgentJob {
  if (job.status !== 'blocked' || isBlockedWorkbenchRunResumable(job)) return job
  const originalBlocker = job.blockedReason || 'no persisted continuation evidence'
  const closed = updateAgentJob(job.id, {
    status: 'cancelled',
    blockedDisposition: 'historical',
    activeTaskId: undefined,
    activePacketId: undefined,
    requiresConfirmation: false,
    confirmationReason: undefined,
    blockedReason: originalBlocker,
    summary: `Historical blocked run closed during lifecycle reconciliation. Original blocker: ${originalBlocker}`,
    nextActions: []
  })
  appendAgentEvent({
    jobId: closed.id,
    sourceId: closed.sourceId,
    type: 'job_cancelled',
    activityKind: 'run_cancelled',
    message: 'Historical blocked run terminalized during lifecycle reconciliation; persisted evidence was retained.',
    status: closed.status
  })
  return closed
}

function reconcileHistoricalPausedWorkbenchRun(job: AgentJob): AgentJob {
  if (job.status !== 'paused' || isPausedWorkbenchRunResumable(job)) return job
  const originalReason = job.blockedReason || 'no persisted continuation evidence'
  const closed = updateAgentJob(job.id, {
    status: 'cancelled',
    pausedDisposition: 'historical',
    activeTaskId: undefined,
    activePacketId: undefined,
    blockedReason: originalReason,
    summary: `Historical paused run closed during lifecycle reconciliation. Original reason: ${originalReason}`,
    nextActions: []
  })
  appendAgentEvent({
    jobId: closed.id,
    sourceId: closed.sourceId,
    type: 'job_cancelled',
    activityKind: 'run_cancelled',
    message: 'Historical paused run terminalized during lifecycle reconciliation; persisted evidence was retained.',
    status: closed.status
  })
  return closed
}

function compactText(value: string | undefined, limit = COMPACT_TEXT_LIMIT): string | undefined {
  if (!value) return undefined
  return value.length > limit ? `${value.slice(0, limit - 3)}...` : value
}

function compactList(values: string[], limit = 4): string[] {
  return values.slice(0, limit).map(value => compactText(value, COMPACT_LIST_ITEM_LIMIT) || '')
}

function boundedPercent(completed: number, total: number): number {
  if (!Number.isFinite(total) || total <= 0) return 0
  return Math.min(100, Math.max(0, Math.round((Math.max(0, completed) / total) * 100)))
}

export function tenCellProgressBar(percent: number): string {
  const bounded = Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0))
  const filled = Math.min(10, Math.max(0, Math.round(bounded / 10)))
  return `${'●'.repeat(filled)}${'○'.repeat(10 - filled)}`
}

function progressValue(label: string, completed: number, total: number): CompactProgress {
  const numerator = Math.max(0, Math.floor(completed))
  const denominator = Math.max(0, Math.floor(total))
  if (denominator === 0) {
    return {
      numerator: 0,
      denominator: 0,
      bar: '—',
      accessibleLabel: `${label} progress unknown`,
      confidence: 'unknown'
    }
  }
  const bounded = Math.min(100, Math.max(0, Math.round((Math.min(numerator, denominator) / denominator) * 100)))
  return {
    percent: bounded,
    numerator: Math.min(numerator, denominator),
    denominator,
    bar: tenCellProgressBar(bounded),
    accessibleLabel: `${label} progress ${bounded} percent`,
    confidence: 'exact'
  }
}

function taskProgress(status: AgentTaskStatus | undefined): CompactProgress {
  if (status === 'completed' || status === 'skipped') return progressValue('Task', 1, 1)
  return progressValue('Task', 0, 0)
}

export function buildCompactStatusProjection(job: AgentJob): CompactStatusProjection {
  const allTasks = job.roadmapPhases.flatMap(phase => phase.tasks)
  const activeTasks = allTasks.filter(task => task.status !== 'skipped')
  const isOpenStatus = (status: AgentTaskStatus) => status === 'running' || status === 'pending' || status === 'blocked' || status === 'failed'
  const activePhase = job.roadmapPhases.find(phase => phase.tasks.some(task => task.id === job.activeTaskId && isOpenStatus(task.status)))
    || job.roadmapPhases.find(phase => phase.tasks.some(task => isOpenStatus(task.status)))
    || job.roadmapPhases[job.roadmapPhases.length - 1]
  const activeTask = activePhase?.tasks.find(task => task.id === job.activeTaskId && isOpenStatus(task.status))
    || activePhase?.tasks.find(task => isOpenStatus(task.status))
  const activePhaseTasks = activePhase?.tasks.filter(task => task.status !== 'skipped') || []
  const completedOverall = activeTasks.filter(task => task.status === 'completed').length
  const completedPhase = activePhaseTasks.filter(task => task.status === 'completed').length
  const overall = progressValue('Run overall', completedOverall, activeTasks.length)
  const phase = progressValue('Run phase', completedPhase, activePhaseTasks.length)
  const task = taskProgress(activeTask?.status)
  const deltaCount = Math.max(0, Math.floor(job.lastAcceptedTaskDelta || 0))
  const deltaPercent = boundedPercent(deltaCount, activeTasks.length)
  const humanize = (value: unknown, limit: number) => typeof value === 'string'
    ? compactText(value.replace(/\b(?:packet|run|session|source|request|task|phase)[-_][a-z0-9][a-z0-9-]{5,}\b/gi, 'the current work'), limit)
    : undefined
  const blocker = humanize(job.blockedReason || job.confirmationReason, 180)
  const nextAction = humanize(job.nextActions[0], 140)
  const phaseTitle = compactText(activePhase?.title, 120)
  const taskTitle = compactText(activeTask?.title, 140)
  const currentPosition = compactText(
    phaseTitle && taskTitle ? `${phaseTitle} → ${taskTitle}` : taskTitle || phaseTitle || 'No active task',
    240
  ) || 'No active task'
  const humanStatus = job.status === 'completed'
    ? 'done'
    : ['blocked', 'failed', 'needs_confirmation', 'cancelled'].includes(job.status)
      ? 'blocked'
      : 'in progress'
  const progressLabel = (progress: CompactProgress) => progress.percent === undefined ? '—' : `${progress.percent}%`
  const completedTitles = activeTasks.filter(item => item.status === 'completed').map(item => compactText(item.title, 75) || 'Untitled task')
  const remainingTitles = activeTasks.filter(item => item.status !== 'completed').map(item => compactText(item.title, 75) || 'Untitled task')
  const listSummary = (items: string[]) => items.length === 0 ? 'None' : `${items.slice(0, 3).join('; ')}${items.length > 3 ? `; and ${items.length - 3} more` : ''}`
  const goal = compactText(job.goal, 180) || 'Current project goal'
  const completed = listSummary(completedTitles)
  const remaining = listSummary(remainingTitles)
  const progress = `${overall.bar} ${progressLabel(overall)} (${overall.numerator || 0}/${overall.denominator || 0} active roadmap tasks)`
  const text = [
    humanStatus,
    `Goal: ${goal}`,
    `Progress: ${progress}`,
    `Current: ${currentPosition}`,
    `Completed: ${completed}`,
    `Remaining: ${remaining}`,
    `Blocker: ${blocker || 'None'}`,
    `Next: ${nextAction || (job.status === 'completed' ? 'Review the finished work.' : 'Continue the current project task.')}`
  ].filter(Boolean).join('\n')
  const narrowText = [
    humanStatus,
    `Goal: ${compactText(goal, 70)}`,
    `Progress: ${progressLabel(overall)} (${overall.numerator || 0}/${overall.denominator || 0})`,
    `Current: ${compactText(currentPosition, 70)}`,
    `Completed: ${compactText(completed, 70)}`,
    `Remaining: ${compactText(remaining, 70)}`,
    `Blocker: ${compactText(blocker || 'None', 65)}`,
    `Next: ${compactText(nextAction || (job.status === 'completed' ? 'Review finished work.' : 'Continue current task.'), 65)}`
  ].filter(Boolean).join('\n')

  return {
    repository: job.sourceId,
    runId: job.id,
    status: job.status,
    phaseId: activePhase?.id,
    phaseTitle,
    taskId: activeTask?.id,
    taskTitle,
    overall,
    phase,
    task,
    deltaCount,
    deltaPercent,
    currentPosition,
    blocker,
    nextAction,
    executionProfile: { engine: 'direct', autonomy: job.autonomyLevel },
    text: compactText(text, 1200) || '',
    narrowText: compactText(narrowText, 515) || ''
  }
}

export function compactAgentJob(job: AgentJob): CompactAgentJob {
  const tasks = job.roadmapPhases.flatMap(phase => phase.tasks.map(task => ({ phase, task })))
  const active = tasks.find(item => item.task.id === job.activeTaskId)

  return {
    id: job.id,
    sourceId: job.sourceId,
    status: job.status,
    currentIteration: job.currentIteration,
    maxIterations: job.maxIterations,
    activeTaskId: job.activeTaskId,
    activePacketId: job.activePacketId,
    completedTaskCount: job.completedTaskCount,
    lastAcceptedTaskDelta: job.lastAcceptedTaskDelta,
    totalTaskCount: tasks.filter(item => item.task.status !== 'skipped').length,
    nextActions: compactList(job.nextActions, 3),
    summary: compactText(job.summary) || '',
    handoffPath: job.handoffPath,
    autoCommit: job.autoCommit,
    autoPush: job.autoPush,
    requiresConfirmation: job.requiresConfirmation,
    confirmationReason: compactText(job.confirmationReason, 300),
    blockedReason: compactText(job.blockedReason, 300),
    lastKnownGitStatus: compactText(job.lastKnownGitStatus, 700),
    activeTask: active ? {
      id: active.task.id,
      title: active.task.title,
      phaseTitle: active.phase.title,
      status: active.task.status,
      acceptanceCriteria: compactList(active.task.acceptanceCriteria, 3),
      validation: compactList(active.task.validation, 3)
    } : undefined,
    roadmapSummary: job.roadmapPhases.map(phase => ({
      id: phase.id,
      title: phase.title,
      status: phase.status,
      completedTasks: phase.tasks.filter(task => task.status === 'completed').length,
      totalTasks: phase.tasks.filter(task => task.status !== 'skipped').length
    })),
    compiledPlan: job.compiledPlan ? {
      planId: job.compiledPlan.planId,
      planDigest: job.compiledPlan.planDigest,
      status: job.compiledPlan.status,
      currentTaskId: job.compiledPlan.currentTaskId,
      currentPacketId: job.compiledPlan.currentPacketId,
      packetCount: job.compiledPlan.evidence.packetCount,
      schedulerReadyPacketCount: job.compiledPlan.evidence.schedulerReadyPacketCount,
      gateKinds: job.compiledPlan.evidence.gateKinds.slice(0, 8),
      stopKinds: job.compiledPlan.evidence.stopKinds.slice(0, 8)
    } : undefined,
    compactStatus: buildCompactStatusProjection(job)
  }
}


export type AgentJobControlAction = 'pause' | 'resume' | 'cancel'

export function controlAgentJob(jobId: string, action: AgentJobControlAction, reason?: string): AgentJob {
  const job = getAgentJob(jobId)
  if (!job) throw new Error(`Agent job not found: ${jobId}`)
  const safeReason = reason ? String(reason).slice(0, COMPACT_TEXT_LIMIT) : undefined
  if (action === 'pause') {
    if (job.status !== 'running' && job.status !== 'queued') throw new Error(`Cannot pause job in ${job.status} state`)
    const now = new Date().toISOString()
    const budget = pauseRunExecutionBudget(job.executionBudget, now)
    const budgetedJob = persistRunBudgetState(job, budget, budget.reasonCode)
    return updateAgentJob(jobId, {
      status: 'paused',
      pausedDisposition: 'resumable',
      summary: safeReason ? `Sequential run paused: ${safeReason}` : 'Sequential run paused.',
      nextActions: ['Resume, cancel, or ask Custom GPT for targeted reasoning/coding before continuing.'],
      blockedReason: budgetedJob.blockedReason
    })
  }
  if (action === 'resume') {
    if (job.status !== 'paused') throw new Error(`Cannot resume job in ${job.status} state`)
    const now = new Date().toISOString()
    const budget = resumeRunExecutionBudget(job.executionBudget, now)
    if (budget.exhausted) throw new Error(`Cannot resume job: Run budget exhausted: ${budget.reasonCode || 'unknown'}`)
    persistRunBudgetState(job, budget)
    return updateAgentJob(jobId, {
      status: 'running',
      pausedDisposition: undefined,
      summary: safeReason ? `Sequential run resumed: ${safeReason}` : 'Sequential run resumed.',
      nextActions: ['Local deterministic runtime can continue. Poll compact status/events for progress.'],
      blockedReason: undefined
    })
  }
  if (action === 'cancel') {
    if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') throw new Error(`Cannot cancel job in ${job.status} state`)
    return updateAgentJob(jobId, {
      status: 'cancelled',
      pausedDisposition: 'historical',
      summary: safeReason ? `Sequential run cancelled: ${safeReason}` : 'Sequential run cancelled.',
      nextActions: ['Start a new bounded sequential job when ready.'],
      blockedReason: undefined,
      requiresConfirmation: false,
      confirmationReason: undefined
    })
  }
  throw new Error(`Unsupported agent control action: ${action}`)
}




export function getActiveWorkbenchRun(sourceId: string): Record<string, unknown> | undefined {
  const normalizedSourceId = String(sourceId || '').trim()
  if (!normalizedSourceId) return undefined
  const sourceJobs = listAgentJobs().filter(job => job.sourceId === normalizedSourceId)
  const candidates = sourceJobs.filter(job =>
    job.sourceId === normalizedSourceId && !['completed', 'failed', 'cancelled'].includes(job.status)
  )
  const reconciled = candidates.map(job => reconcileHistoricalPausedWorkbenchRun(reconcileHistoricalBlockedWorkbenchRun(reconcileStaleWorkbenchRun(job))))
  const active = reconciled.find(job => ['queued', 'running', 'needs_confirmation'].includes(job.status))
    || sourceJobs.find(job => job.status === 'completed' && Date.now() - Date.parse(job.updatedAt) <= COMPLETED_RUN_PROJECTION_RETENTION_MS)
  if (!active) return undefined
  requireWorkbenchRunSession(active)
  const compact = compactAgentJob(active)
  const resumeProjection = active.resumeProjection && isResumeProjectionFresh(active.resumeProjection, { run: active })
    ? active.resumeProjection
    : buildResumeProjection({ run: active })
  return {
    runVersion: active.runVersion,
    id: active.id,
    sessionId: workbenchSessionIdForRun(active.id),
    sourceId: active.sourceId,
    originRequestId: active.originRequestId,
    goal: compactText(active.goal, 500),
    status: active.status,
    planVersion: active.planVersion,
    startingCommit: active.startingCommit,
    currentCommit: active.currentCommit,
    completedPacketIds: active.completedPacketIds.slice(-20),
    resumeState: {
      nextTaskId: active.resumeState.nextTaskId,
      nextFiles: active.resumeState.nextFiles.slice(0, 5),
      nextSymbols: active.resumeState.nextSymbols.slice(0, 5),
      instructions: compactList(active.resumeState.instructions, 4)
    },
    metrics: active.metrics,
    activeTask: compact.activeTask,
    roadmapSummary: compact.roadmapSummary,
    completedTaskCount: compact.completedTaskCount,
    totalTaskCount: compact.totalTaskCount,
    compiledPlan: compact.compiledPlan,
    summary: compact.summary,
    nextActions: compact.nextActions,
    handoffPath: compact.handoffPath,
    requiresConfirmation: compact.requiresConfirmation,
    confirmationReason: compact.confirmationReason,
    blockedReason: compact.blockedReason,
    resumeProjection,
    ...(active.handoffProjection ? { handoffProjection: active.handoffProjection } : {}),
    updatedAt: active.updatedAt
  }
}

/** Resolve every non-terminal run from one persisted job-store read. */
export function listActiveWorkbenchRuns(): Array<Record<string, unknown> & { sourceId: string; status: string }> {
  let historicalReconciliationsRemaining = MAX_HISTORICAL_RUN_RECONCILIATIONS_PER_PROJECTION
  const shouldReconcileHistoricalRun = (job: AgentJob): boolean => {
    if (historicalReconciliationsRemaining <= 0) return false
    if (job.status === 'paused') {
      return job.pausedDisposition === 'historical'
        || job.blockedReason?.startsWith('Run budget exhausted:') === true
        || isReconciledStaleWorkbenchRun(job)
    }
    return job.status === 'blocked' && job.blockedDisposition !== 'resumable'
  }
  const reconcileBoundedHistoricalRun = (job: AgentJob): AgentJob => {
    if (!shouldReconcileHistoricalRun(job)) return job
    const reconciled = reconcileHistoricalPausedWorkbenchRun(reconcileHistoricalBlockedWorkbenchRun(job))
    if (reconciled !== job) historicalReconciliationsRemaining -= 1
    return reconciled
  }
  return listAgentJobs()
    .filter(job => !['completed', 'failed', 'cancelled'].includes(job.status))
    .map(job => reconcileStaleWorkbenchRun(job))
    .map(reconcileBoundedHistoricalRun)
    .filter(job => ['queued', 'running', 'needs_confirmation', 'paused', 'blocked'].includes(job.status))
    .filter(job => job.status !== 'blocked' || (job.blockedDisposition !== 'historical' && isBlockedWorkbenchRunResumable(job)))
    .filter(job => job.status !== 'paused' || (job.pausedDisposition !== 'historical' && job.blockedReason?.startsWith('Run budget exhausted:') !== true && !isReconciledStaleWorkbenchRun(job) && isPausedWorkbenchRunResumable(job)))
    .map(active => {
      requireWorkbenchRunSession(active)
      const compact = compactAgentJob(active)
      const resumeProjection = active.resumeProjection && isResumeProjectionFresh(active.resumeProjection, { run: active })
        ? active.resumeProjection
        : buildResumeProjection({ run: active })
      return {
        runVersion: active.runVersion,
        id: active.id,
        sessionId: workbenchSessionIdForRun(active.id),
        sourceId: active.sourceId,
        originRequestId: active.originRequestId,
        goal: compactText(active.goal, 500),
        status: active.status,
        summary: compact.summary,
        nextActions: compact.nextActions,
        requiresConfirmation: compact.requiresConfirmation,
        confirmationReason: compact.confirmationReason,
        blockedReason: compact.blockedReason,
        ...(active.status === 'blocked' || active.status === 'paused' ? { resumable: true } : {}),
        activeTask: compact.activeTask,
        resumeProjection,
        updatedAt: active.updatedAt
      }
    })
}

export function reconcileStaleWorkbenchRun(job: AgentJob, now = new Date()): AgentJob {
  if (job.status !== 'running' && job.status !== 'queued') return job
  const latestEventRecord = listAgentEvents({ jobId: job.id, limit: 1 }).events[0]
  const latestEvent = latestEventRecord?.createdAt
  if (isBoundedWorkbenchActionRun(job) && latestEventRecord && ['response_completed', 'read_recovered', 'command_completed', 'task_committed'].includes(latestEventRecord.type)) {
    return finalizeBoundedWorkbenchActionRun(job.id, 'Bounded repository operation completed with persisted evidence.')
  }
  const assessment = assessWorkbenchRunLiveness({
    status: job.status,
    updatedAt: job.updatedAt,
    lastEventAt: latestEvent,
    now: now.toISOString(),
    staleAfterMs: isBoundedWorkbenchActionRun(job) ? WORKBENCH_ACTION_RUN_STALE_AFTER_MS : undefined
  })
  if (!assessment.stale) return job

  const reason = `${WORKBENCH_STALE_RUN_REASON}: last activity ${assessment.lastSignalAt}`
  const paused = updateAgentJob(job.id, {
    status: 'paused',
    blockedReason: reason,
    summary: 'Run paused because no recent lifecycle activity or executor heartbeat was recorded. Review the activity ledger before resuming.',
    nextActions: ['Review the last activity event and executor availability.', 'Resume only after confirming the intended task and source.']
  })
  appendAgentEvent({
    jobId: paused.id,
    sourceId: paused.sourceId,
    type: 'job_paused',
    activityKind: 'run_progress',
    message: 'Run paused after stale lifecycle activity was reconciled; executor state is unknown.',
    status: paused.status,
    requestId: paused.originRequestId
  })
  return paused
}

export function isBoundedWorkbenchActionRun(job: Pick<AgentJob, 'goal'>): boolean {
  return job.goal.startsWith('External Workbench task:') || job.goal.startsWith('External Workbench file task:')
}

/** Terminalize one-shot Action probes without changing owner-created runs. */
export function finalizeBoundedWorkbenchActionRun(runId: string, summary: string): AgentJob {
  const job = getAgentJob(runId)
  if (!job) throw new Error(`Agent job not found: ${runId}`)
  if (!isBoundedWorkbenchActionRun(job) || ['completed', 'failed', 'cancelled'].includes(job.status)) return job
  const completed = updateAgentJob(job.id, {
    status: 'completed',
    activeTaskId: undefined,
    summary,
    nextActions: []
  })
  appendAgentEvent({
    jobId: completed.id,
    sourceId: completed.sourceId,
    type: 'job_completed',
    activityKind: 'run_completed',
    message: summary,
    status: completed.status
  })
  return completed
}

/** Persist a bounded Action rejection without changing owner-created runs. */
export function blockBoundedWorkbenchActionRun(runId: string, reason: string, summary: string): AgentJob {
  const job = getAgentJob(runId)
  if (!job) throw new Error(`Agent job not found: ${runId}`)
  if (!isBoundedWorkbenchActionRun(job) || ['completed', 'failed', 'cancelled'].includes(job.status)) return job
  const blocked = updateAgentJob(job.id, {
    status: 'blocked',
    blockedDisposition: 'historical',
    activeTaskId: undefined,
    blockedReason: reason,
    summary,
    nextActions: []
  })
  appendAgentEvent({
    jobId: blocked.id,
    sourceId: blocked.sourceId,
    type: 'job_blocked',
    activityKind: 'run_blocked',
    message: summary,
    status: blocked.status
  })
  return blocked
}

export type WorkbenchActionRunBinding = {
  runId: string
  sessionId: string
  sourceId: string
  status: string
  goal: string
  created: boolean
}

export type WorkbenchActionSessionReuseInput = {
  sourceId: string
  goal: string
  run: Record<string, unknown>
  session?: WorkbenchSessionStoreOptions
}

/**
 * A read bootstrap may expose a run only when the same task still owns a
 * command-admissible session. Source/status alone is insufficient: a long-
 * lived source can retain an unrelated running task whose session has been
 * paused, replaced, or otherwise detached from the run.
 */
export function canReuseWorkbenchSessionForCommand(input: WorkbenchActionSessionReuseInput): boolean {
  const runId = typeof input.run.id === 'string' ? input.run.id : ''
  const runSourceId = typeof input.run.sourceId === 'string' ? input.run.sourceId : ''
  const runGoal = typeof input.run.goal === 'string' ? input.run.goal : ''
  const runStatus = typeof input.run.status === 'string' ? input.run.status : ''
  if (!runId || runSourceId !== input.sourceId || runGoal !== input.goal) return false
  if (!['queued', 'running', 'needs_confirmation'].includes(runStatus)) return false

  const session = getWorkbenchSession(workbenchSessionIdForRun(runId), input.session)
  if (!session || 'ok' in session) return false
  if (session.status !== 'active') return false
  if (session.activeRunId !== runId) return false
  if (session.lockedSourceIds.length !== 1 || session.lockedSourceIds[0] !== input.sourceId) return false
  return true
}

export function ensureWorkbenchActionRun(params: { sourceId: string; goal: string; requestId?: string; session?: WorkbenchSessionStoreOptions }): WorkbenchActionRunBinding {
  const sourceId = String(params.sourceId || '').trim()
  const goal = sanitizeGoal(params.goal)
  if (!sourceId) throw new Error('sourceId is required')

  const active = getActiveWorkbenchRun(sourceId)
  const reusable = active
    && !isReconciledStaleWorkbenchRun(active as { status: string; blockedReason?: string })
    && canReuseWorkbenchSessionForCommand({ sourceId, goal, run: active, session: params.session })
  if (!reusable) {
    // A paused/blocked/recovery-required run is historical recovery state, not
    // a valid bootstrap session for a fresh read. Starting a bounded action run
    // here prevents the next read-only command from inheriting a non-active
    // session and failing admission with session_invalid. The prior run remains
    // available for explicit owner-directed resume.
    const run = startAgentJob({
      sourceId,
      goal,
      requestId: params.requestId,
      maxIterations: 1,
      autoCommit: false,
      autoPush: false,
      autonomyLevel: 'hands_off_safe',
      session: params.session
    })
    appendAgentEvent({
      jobId: run.id,
      sourceId: run.sourceId,
      type: 'job_started',
      message: 'Bounded Workbench action run started for the selected repository.',
      status: run.status,
      requestId: params.requestId
    })
    return {
      runId: run.id,
      sessionId: workbenchSessionIdForRun(run.id),
      sourceId,
      status: run.status,
      goal: run.goal,
      created: true
    }
  }

  return {
    runId: String(active.id),
    sessionId: workbenchSessionIdForRun(String(active.id)),
    sourceId,
    status: String(active.status),
    goal: String(active.goal || goal),
    created: false
  }
}




export function createWorkbenchRun(params: Parameters<typeof startAgentJob>[0]): { run: AgentJob; created: boolean } {
  const sourceId = String(params.sourceId || '').trim()
  if (!sourceId) throw new Error('sourceId is required')
  // Paused runs are historical recovery state, not an active-run conflict.
  // Only a live or confirmation-gated run may reserve the source for a new
  // create request; resuming paused or blocked history still requires its
  // exact ID.
  let existing = listAgentJobs().find(job =>
    job.sourceId === sourceId && ['queued', 'running', 'needs_confirmation'].includes(job.status)
  )
  if (existing) existing = reconcileStaleWorkbenchRun(existing)
  if (existing) {
    if (isReconciledStaleWorkbenchRun(existing)) {
      existing = undefined
    }
  }
  if (existing) {
    if (existing.goal.trim() === String(params.goal || '').trim()) {
      requireWorkbenchRunSession(existing)
      return { run: existing, created: false }
    }
    throw new Error(`Source already has an active Workbench run: ${existing.id}`)
  }
  const run = startAgentJob(params)
  appendAgentEvent({
    jobId: run.id,
    sourceId: run.sourceId,
    type: 'job_started',
    message: `Workbench run started: ${run.goal}`,
    status: run.status
  }, { now: () => new Date(run.createdAt) })
  return { run, created: true }
}

export function resumeWorkbenchRun(params: { sourceId: string; runId?: string }): AgentJob {
  const sourceId = String(params.sourceId || '').trim()
  if (!sourceId) throw new Error('sourceId is required')
  const requested = params.runId ? getAgentJob(params.runId) : undefined
  const run = requested
    ? reconcileHistoricalBlockedWorkbenchRun(requested)
    : listAgentJobs()
      .filter(job => job.sourceId === sourceId && !['completed', 'failed', 'cancelled'].includes(job.status))
      .map(job => reconcileHistoricalPausedWorkbenchRun(reconcileHistoricalBlockedWorkbenchRun(job)))
      .find(job => ['queued', 'running', 'paused', 'needs_confirmation'].includes(job.status) || (job.status === 'blocked' && isBlockedWorkbenchRunResumable(job)))
  const recoverableGoalFailure = run ? findRecoverableGoalPacketFailure(run, sourceId) : undefined
  const now = new Date().toISOString()
  const resumeCandidate = (run?.status === 'blocked' && isBlockedWorkbenchRunResumable(run)) || (run?.status === 'failed' && recoverableGoalFailure)
    ? { ...run, status: 'blocked' as const, blockedDisposition: 'resumable' as const }
    : run?.status === 'paused'
    ? { ...run, executionBudget: resumeRunExecutionBudget(run.executionBudget, now) }
    : run
  const decision = evaluateResumeWorkflow({
    lockedSourceId: sourceId,
    run: resumeCandidate,
    now
  })
  if (!decision.eligible || !run) {
    throw new Error(`Workbench run cannot resume: ${decision.reason || 'not_eligible'}; ${decision.nextAction}`)
  }
  if (run.status === 'running') {
    requireWorkbenchRunSession(run)
    return run.resumeProjection && isResumeProjectionFresh(run.resumeProjection, { run })
      ? run
      : persistResumeProjectionRepair(run, decision.projection || buildResumeProjection({ run }))
  }

  const resumableBlocked = (run.status === 'blocked' && isBlockedWorkbenchRunResumable(run))
    || (run.status === 'failed' && Boolean(recoverableGoalFailure))
  let resumePacket: ReturnType<typeof listWorkbenchPacketRecords>[number] | undefined
  let resumeSourceRoot: string | undefined
  let resumeTaskId: string | undefined
  if (resumableBlocked) {
    resumeTaskId = recoverableGoalFailure?.record.packet.taskId || run.resumeState.nextTaskId || run.activeTaskId
    const taskIds = new Set([resumeTaskId, run.resumeState.nextTaskId, run.activeTaskId].filter((value): value is string => Boolean(value)))
    const queuedPackets = listWorkbenchPacketRecords({ runId: run.id, sourceId, limit: 20 })
      .filter(record => record.status === 'queued')
    resumePacket = run.activePacketId
      ? queuedPackets.find(record => record.packet.packetId === run.activePacketId)
      : queuedPackets.find(record => taskIds.has(record.packet.taskId))
    if (!resumePacket && !recoverableGoalFailure) {
      throw new Error(`Workbench run remains blocked: ${run.blockedReason || 'no forward packet is available.'} Resume requires a newly reserved, exact-path packet for task ${run.resumeState.nextTaskId || run.activeTaskId || 'the current roadmap task'}. No run state was changed.`)
    }
    const source = getSourcesSafe().find(item => item.id === sourceId && item.enabled && isSourcePathAvailable(item.path))
    if (!source) throw new Error(`Workbench run remains blocked: configured repository source ${sourceId} is unavailable. No run state was changed.`)
    resumeSourceRoot = source.path
    if (recoverableGoalFailure && !resumePacket) {
      // The failed packet has no useful work to retry. Consume the one automatic
      // repair allowance, then reopen this same roadmap task for explicit
      // Goal Mode re-planning; a later failure remains blocked rather than looping.
      exhaustWorkbenchRepairState({
        runId: run.id,
        taskId: recoverableGoalFailure.record.packet.taskId,
        failedPacketId: recoverableGoalFailure.record.packet.packetId
      })
    }
  }

  if (resumeCandidate?.executionBudget) persistRunBudgetState(run, resumeCandidate.executionBudget)
  const resumed = updateAgentJob(run.id, {
    status: 'running',
    ...(resumePacket
      ? { activePacketId: resumePacket.packet.packetId, activeTaskId: resumePacket.packet.taskId }
      : recoverableGoalFailure
        ? { activePacketId: undefined, activeTaskId: resumeTaskId }
        : {}),
    metrics: {
      ...run.metrics,
      userSupervisionEvents: run.metrics.userSupervisionEvents + 1
    },
    summary: recoverableGoalFailure
      ? `Workbench Goal Mode resumed at task ${resumeTaskId} after packet ${recoverableGoalFailure.record.packet.packetId} failed before useful work; rollback was verified. Re-plan a corrected exact-path packet and validate it.`
      : `Workbench run resumed from projection ${decision.projection?.contentHash || 'rebuilt'}. ${decision.nextAction}`,
    ...(recoverableGoalFailure
      ? {
          nextActions: [`Re-plan task ${resumeTaskId} using the persisted failure evidence and exact paths, then dispatch one corrected packet with validation.`],
          resumeState: {
            ...run.resumeState,
            nextTaskId: resumeTaskId,
            nextFiles: recoverableGoalFailure.record.exactPaths,
            instructions: [
              `Previous packet ${recoverableGoalFailure.record.packet.packetId} failed before any useful step; its changes were rolled back.`,
              ...recoverableGoalFailure.result.errors.map(error => `${error.code}: ${error.message}`),
              `Re-plan task ${resumeTaskId} with exact paths ${recoverableGoalFailure.record.exactPaths.join(', ')} and explicit validation.`
            ].slice(0, 4)
          }
        }
      : {}),
    blockedReason: undefined,
    blockedDisposition: undefined,
    pausedDisposition: undefined
  })
  if (resumePacket && resumeSourceRoot) {
    const { scheduleWorkbenchPacket } = require('./workbench-packet-coordinator') as typeof import('./workbench-packet-coordinator')
    const scheduled = scheduleWorkbenchPacket({
      packetId: resumePacket.packet.packetId,
      sourceId,
      sourceRootFor: requestedSourceId => requestedSourceId === sourceId ? resumeSourceRoot : undefined
    })
    if (scheduled.status === 'rejected') {
      const reason = `Queued recovery packet ${resumePacket.packet.packetId} could not be scheduled: ${scheduled.reason || 'scheduler rejected it.'}`
      updateAgentJob(run.id, {
        status: 'blocked',
        activePacketId: undefined,
        blockedDisposition: 'resumable',
        blockedReason: reason,
        summary: reason,
        nextActions: [`Resolve the packet scheduler blocker, then resume packet ${resumePacket.packet.packetId}.`]
      })
      throw new Error(reason)
    }
  }
  return resumed
}

function findRecoverableGoalPacketFailure(run: AgentJob, sourceId: string): {
  record: NonNullable<ReturnType<typeof getWorkbenchPacketRecord>>
  result: NonNullable<ReturnType<typeof getWorkbenchPacketResult>>
} | undefined {
  if (run.sourceId !== sourceId || !['failed', 'blocked'].includes(run.status)) return undefined
  if (run.status === 'blocked' && run.blockedDisposition !== 'resumable') return undefined
  const taskId = run.resumeState.nextTaskId || run.activeTaskId
  const candidates = listWorkbenchPacketRecords({ runId: run.id, sourceId, limit: 100 })
    .filter(record => record.status === 'failed'
      && record.packet.runId === run.id
      && record.packet.sourceId === sourceId
      && record.packet.goalDispatch?.continueRoadmap === true
      && (!taskId || record.packet.taskId === taskId))
    .sort((left, right) => (right.failedAt || right.updatedAt).localeCompare(left.failedAt || left.updatedAt))
  for (const record of candidates) {
    const result = getWorkbenchPacketResult(record.packet.packetId)
    const repair = getWorkbenchRepairState(run.id, record.packet.taskId)
    if (!result || result.status !== 'failed' || result.runId !== run.id || result.sourceId !== sourceId) continue
    if (!repair || repair.status !== 'eligible' || repair.attemptCount !== 0 || repair.failedPacketId !== record.packet.packetId) continue
    if (result.completedSteps !== 0 || result.writesPerformed || !result.rolledBack || result.changedPaths.length > 0) continue
    if (record.exactPaths.length === 0 || result.errors.length === 0) continue
    return { record, result }
  }
  return undefined
}

export function closeWorkbenchRun(params: { sourceId: string; runId: string; summary: string }): AgentJob {
  const sourceId = String(params.sourceId || '').trim()
  const runId = String(params.runId || '').trim()
  const summary = String(params.summary || '').trim()
  if (!sourceId) throw new Error('sourceId is required')
  if (!runId) throw new Error('runId is required')
  if (!summary) throw new Error('summary is required')
  const run = getAgentJob(runId)
  if (!run || run.sourceId !== sourceId) throw new Error('Workbench run not found for source')
  if (['completed', 'failed', 'cancelled'].includes(run.status)) throw new Error(`Workbench run is already terminal: ${run.status}`)
  return updateAgentJob(run.id, {
    status: 'completed',
    activeTaskId: undefined,
    summary,
    resumeState: {
      nextTaskId: undefined,
      nextFiles: [],
      nextSymbols: [],
      instructions: []
    }
  })
}
