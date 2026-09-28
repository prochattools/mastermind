import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildCompactStatusProjection, type AgentJob } from './agent-jobs'
import { buildResumeProjection, isResumeProjectionFresh } from './resume-projection'

function makeJob(overrides: Partial<AgentJob> = {}): AgentJob {
  return {
    runVersion: 1,
    id: 'run-private-identifier-123456',
    sourceId: 'source-private-identifier-123456',
    goal: 'Add a small feature to the project',
    mode: 'repo_agent',
    planVersion: 1,
    completedPacketIds: [],
    resumeState: { nextTaskId: 'task-next-000001', nextFiles: [], nextSymbols: [], instructions: [] },
    metrics: { completedPackets: 0, failedPackets: 0, repairAttempts: 0, userSupervisionEvents: 0 },
    executionBudget: {} as AgentJob['executionBudget'],
    status: 'running',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    maxIterations: 10,
    currentIteration: 1,
    autonomyLevel: 'hands_off_safe',
    documentationPath: 'docs/progress.md',
    reviewEveryStep: false,
    gitAuthorityExplicit: true,
    autoCommit: false,
    autoPush: false,
    requiresConfirmation: false,
    steps: [],
    roadmapPhases: [{
      id: 'phase-private-identifier-123456',
      title: 'Implementation',
      status: 'running',
      tasks: [
        { id: 'task-done-000001', title: 'Inspect existing code', status: 'completed', description: '', acceptanceCriteria: [], validation: [] },
        { id: 'task-skipped-000001', title: 'Unneeded optional step', status: 'skipped', description: '', acceptanceCriteria: [], validation: [] },
        { id: 'task-next-000001', title: 'Implement the feature', status: 'running', description: '', acceptanceCriteria: [], validation: [] }
      ]
    }],
    activeTaskId: 'task-next-000001',
    completedTaskCount: 1,
    lastAcceptedTaskDelta: 0,
    nextActions: ['Continue task-next-000001 after packet-private-identifier-123456 finishes.'],
    summary: '',
    handoffPath: 'docs/progress.md',
    resumeInstructions: [],
    ...overrides
  }
}

test('human status is concise, starts with a canonical state, and omits orchestration identifiers', () => {
  const projection = buildCompactStatusProjection(makeJob({
    blockedReason: 'Packet packet-private-identifier-123456 could not continue.'
  }))

  assert.equal(projection.overall.percent, 50)
  assert.equal(projection.overall.numerator, 1)
  assert.equal(projection.overall.denominator, 2)
  for (const text of [projection.text, projection.narrowText]) {
    assert.ok(text.startsWith('in progress\n'))
    for (const section of ['Goal:', 'Progress:', 'Current:', 'Completed:', 'Remaining:', 'Blocker:', 'Next:']) {
      assert.ok(text.includes(section), `missing ${section}`)
    }
    assert.equal(text.includes('source-private-identifier'), false)
    assert.equal(text.includes('run-private-identifier'), false)
    assert.equal(text.includes('packet-private-identifier'), false)
    assert.equal(text.includes('direct/hands_off_safe'), false)
  }
  assert.ok(projection.text.includes('50% (1/2 active roadmap tasks)'))
  assert.ok(projection.text.includes('Unneeded optional step') === false)
})

test('human status uses only done, in progress, or blocked as its first line', () => {
  assert.ok(buildCompactStatusProjection(makeJob({ status: 'completed' })).text.startsWith('done\n'))
  assert.ok(buildCompactStatusProjection(makeJob({ status: 'needs_confirmation' })).text.startsWith('blocked\n'))
  assert.ok(buildCompactStatusProjection(makeJob({ status: 'failed' })).text.startsWith('blocked\n'))
})

test('durable resume progress uses the same non-skipped roadmap basis', () => {
  const run = makeJob()
  const projection = buildResumeProjection({ run })
  assert.deepEqual(projection.progress.overall, { completed: 1, total: 2, percent: 50 })
  assert.deepEqual(projection.progress.phase, { completed: 1, total: 2, percent: 50 })
  assert.equal(isResumeProjectionFresh(projection, { run }), true)
})
