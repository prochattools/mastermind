import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import { getAgentJob, updateAgentJob } from './agent-jobs'
import { runSafeCommand } from './command-runner'
import { getWorkbenchPacketResult } from './workbench-packet-results'
import { getWorkbenchPacketRecord } from './workbench-packet-store'
import { verifyExactPathSet } from './workbench-packet-executor'

const FULL_COMMIT = /^[0-9a-f]{40}$/i

export type WorkbenchRunPushResult = {
  status: 'pushed' | 'already_current' | 'blocked' | 'failed'
  message: string
  remote?: string
  branch?: string
  commitHash?: string
}

function git(sourceRoot: string, args: string[]): string {
  return execFileSync('git', ['-C', sourceRoot, ...args], {
    encoding: 'utf8',
    timeout: 10_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  }).trim()
}

function block(message: string): WorkbenchRunPushResult {
  return { status: 'blocked', message }
}

function remoteBranchHead(sourceRoot: string, remote: string, branch: string): string | null {
  const result = git(sourceRoot, ['ls-remote', '--refs', remote, `refs/heads/${branch}`])
  const first = result.split(/\r?\n/).find(Boolean)
  if (!first) return null
  const hash = first.split(/\s+/)[0]
  return typeof hash === 'string' && FULL_COMMIT.test(hash) ? hash : null
}

function exactPushUrl(sourceRoot: string, remote: string): string {
  const urls = git(sourceRoot, ['remote', 'get-url', '--push', '--all', remote]).split(/\r?\n/).filter(Boolean)
  if (urls.length !== 1) throw new Error('The authorized remote must have exactly one push destination.')
  return urls[0]!
}

export function remoteBranchHeadForPush(sourceRoot: string, remote: string, branch: string): string | null {
  return remoteBranchHead(sourceRoot, exactPushUrl(sourceRoot, remote), branch)
}

function isAncestor(sourceRoot: string, ancestor: string, descendant: string): boolean {
  try {
    git(sourceRoot, ['merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch {
    return false
  }
}

export async function pushCompletedWorkbenchRun(params: {
  sourceId: string
  sourceRoot: string
  runId: string
}): Promise<WorkbenchRunPushResult> {
  const run = getAgentJob(params.runId)
  if (!run || run.sourceId !== params.sourceId) return block('The authorized project run was not found.')
  if (run.status !== 'completed') return block('Push is available only after the complete roadmap succeeds.')
  const authority = run.pushAuthority
  if (!authority) return block('This goal did not record explicit push authorization.')
  if (!run.startingCommit || !FULL_COMMIT.test(run.startingCommit)) return block('This run has no verified starting commit, so its pushed changes cannot be isolated.')
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(authority.remote)
    || authority.remote.startsWith('-')
    || !/^[A-Za-z0-9._/-]{1,160}$/.test(authority.branch)
    || authority.branch.startsWith('-')
    || authority.branch.includes('..')) return block('The stored push target is invalid.')

  const taskStates = run.roadmapPhases.flatMap(phase => phase.tasks.map(task => task.status))
  if (taskStates.some(status => status === 'pending' || status === 'running' || status === 'blocked' || status === 'failed')) {
    return block('The roadmap still has unfinished or blocked tasks.')
  }

  let currentBranch: string
  let currentHead: string
  let pushUrl: string
  let configuredPushUrlHash: string
  try {
    currentBranch = git(params.sourceRoot, ['branch', '--show-current'])
    currentHead = git(params.sourceRoot, ['rev-parse', 'HEAD'])
    pushUrl = exactPushUrl(params.sourceRoot, authority.remote)
    configuredPushUrlHash = crypto.createHash('sha256').update(pushUrl, 'utf8').digest('hex')
  } catch {
    return block('The authorized branch or remote is no longer available in this repository.')
  }
  if (currentBranch !== authority.localBranch) return block('The checkout moved to a different local branch after push authorization.')
  if (configuredPushUrlHash !== authority.remoteUrlSha256) return block('The configured push destination changed after push authorization.')
  if (!FULL_COMMIT.test(currentHead)) return block('The current Git commit could not be verified.')
  try {
    git(params.sourceRoot, ['check-ref-format', `refs/heads/${authority.branch}`])
  } catch {
    return block('The authorized destination branch is not a valid Git branch name.')
  }

  const runCommitHashes: string[] = []
  for (const packetId of run.completedPacketIds) {
    const packet = getWorkbenchPacketRecord(packetId)
    const result = getWorkbenchPacketResult(packetId)
    if (!packet || packet.packet.runId !== run.id || packet.packet.sourceId !== run.sourceId || !result || result.status !== 'completed') {
      return block('A completed roadmap packet is missing its durable validation record.')
    }
    if (packet.commitHash !== result.commitHash) return block('The durable packet and validation result disagree about the task commit.')
    if (result.writesPerformed && !result.commitHash) return block('A roadmap task changed files without a recorded goal-authorized commit.')
    if (!result.commitHash) continue
    if (!FULL_COMMIT.test(result.commitHash)) return block('A roadmap commit hash is invalid.')
    const passingValidation = result.validation.some(item => item.commandKind !== 'security_scan_paths' && item.status === 'completed')
    if (!passingValidation || result.validation.some(item => item.status !== 'completed')) return block('Every pushed task commit must have passing targeted validation.')
    try {
      const message = git(params.sourceRoot, ['show', '-s', '--format=%B', result.commitHash])
      if (!message.includes(`Workbench-Run: ${run.id}`) || !message.includes(`Workbench-Packet: ${packetId}`)) {
        return block('A task commit is not bound to this roadmap run.')
      }
      const committedPaths = git(params.sourceRoot, ['diff-tree', '--no-commit-id', '--name-only', '-r', result.commitHash]).split(/\r?\n/).filter(Boolean)
      verifyExactPathSet(committedPaths, packet.exactPaths, 'Pushed packet commit')
    } catch {
      return block('A task commit no longer matches its exact authorized file set.')
    }
    runCommitHashes.push(result.commitHash)
  }
  if (runCommitHashes.length === 0) return block('This roadmap has no validated Workbench commits to push.')

  let commitsSinceStart: string[]
  try {
    if (!isAncestor(params.sourceRoot, run.startingCommit, currentHead)) return block('The current branch is no longer a descendant of the run’s starting commit.')
    commitsSinceStart = git(params.sourceRoot, ['rev-list', '--reverse', `${run.startingCommit}..${currentHead}`]).split(/\r?\n/).filter(Boolean)
  } catch {
    return block('The current branch is no longer a descendant of the run’s starting commit.')
  }
  if (commitsSinceStart.length !== runCommitHashes.length
    || commitsSinceStart.some((hash, index) => hash !== runCommitHashes[index])) {
    return block('The branch contains commits outside this authorized roadmap; they will not be pushed.')
  }

  let remoteHead: string | null
  try {
    remoteHead = remoteBranchHead(params.sourceRoot, pushUrl, authority.branch)
  } catch {
    return { status: 'failed', message: 'The authorized remote could not be checked; nothing was pushed.', remote: authority.remote, branch: authority.branch, commitHash: currentHead }
  }
  if (remoteHead === currentHead) {
    const completedAt = new Date().toISOString()
    updateAgentJob(run.id, { pushDelivery: { status: 'already_current', remote: authority.remote, branch: authority.branch, commitHash: currentHead, completedAt } })
    return { status: 'already_current', message: 'The authorized remote already contains the completed roadmap.', remote: authority.remote, branch: authority.branch, commitHash: currentHead }
  }
  if (remoteHead && remoteHead !== run.startingCommit && !runCommitHashes.includes(remoteHead)) {
    return block('The remote branch contains commits outside this authorized roadmap; no push was attempted.')
  }
  if (remoteHead && !isAncestor(params.sourceRoot, remoteHead, currentHead)) {
    return block('The authorized remote branch is not an ancestor of the validated roadmap; no push was attempted.')
  }

  const pushed = await runSafeCommand({
    sourceId: run.sourceId,
    sourceRoot: params.sourceRoot,
    commandKind: 'git_push',
    remote: authority.remote,
    branch: authority.branch,
    timeoutMs: 120_000,
    governedPush: true
  })
  const verifiedHead = pushed.status === 'completed'
    ? (() => { try { return remoteBranchHead(params.sourceRoot, pushUrl, authority.branch) } catch { return null } })()
    : null
  if (pushed.status !== 'completed' || verifiedHead !== currentHead) {
    const message = pushed.status !== 'completed'
      ? `The push did not complete (${pushed.status}); the local commit remains intact.`
      : 'The remote did not confirm the expected commit after push; delivery remains unverified.'
    updateAgentJob(run.id, { pushDelivery: { status: 'failed', remote: authority.remote, branch: authority.branch, commitHash: currentHead, completedAt: new Date().toISOString(), message } })
    return { status: 'failed', message, remote: authority.remote, branch: authority.branch, commitHash: currentHead }
  }
  updateAgentJob(run.id, { pushDelivery: { status: 'pushed', remote: authority.remote, branch: authority.branch, commitHash: currentHead, completedAt: new Date().toISOString() } })
  return { status: 'pushed', message: 'The validated roadmap commits were pushed to the explicitly authorized destination.', remote: authority.remote, branch: authority.branch, commitHash: currentHead }
}
