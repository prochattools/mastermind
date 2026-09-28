import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mastermind-roadmap-input-'))
const previousConfigDir = process.env.WORKBENCH_CONFIG_DIR

test('create-run roadmap input is validated safely and requires one active task', async () => {
  process.env.WORKBENCH_CONFIG_DIR = configDir
  try {
    const { advanceWorkbenchRunAfterPacket, startAgentJob } = await import('./agent-jobs')
    const makeRoadmap = (statuses: string[] = ['running', 'pending']) => [{
      id: 'phase-main',
      title: 'Main phase',
      tasks: statuses.map((status, index) => ({
        id: `task-${index + 1}`,
        title: `Task ${index + 1}`,
        status,
        description: '',
        acceptanceCriteria: [],
        validation: []
      }))
    }]

    assert.equal(startAgentJob({ sourceId: 'valid-roadmap', goal: 'Build feature', roadmapPhases: makeRoadmap() as never }).roadmapPhases[0]?.tasks.length, 2)
    const singleTask = startAgentJob({ sourceId: 'single-task-terminal', goal: 'Complete bounded read' , roadmapPhases: makeRoadmap(['running']) as never })
    const completedSingleTask = advanceWorkbenchRunAfterPacket({ runId: singleTask.id, taskId: 'task-1', packetId: 'packet-single-task' })
    assert.equal(completedSingleTask.status, 'completed')
    assert.throws(() => startAgentJob({ sourceId: 'malformed-roadmap', goal: 'Build feature', roadmapPhases: [{ id: 5, tasks: null }] as never }), /roadmap phase must have an id, title/)
    assert.throws(() => startAgentJob({ sourceId: 'no-active-task', goal: 'Build feature', roadmapPhases: makeRoadmap(['pending', 'pending']) as never }), /exactly one running task/)
    assert.throws(() => startAgentJob({ sourceId: 'multiple-active-tasks', goal: 'Build feature', roadmapPhases: makeRoadmap(['running', 'running']) as never }), /exactly one running task/)
    assert.throws(() => startAgentJob({ sourceId: 'later-task-active', goal: 'Build feature', roadmapPhases: makeRoadmap(['pending', 'running']) as never }), /first task in a new roadmap must be the running task/)
    const duplicateTasks = makeRoadmap(['running', 'pending'])
    duplicateTasks[0]!.tasks[1]!.id = duplicateTasks[0]!.tasks[0]!.id
    assert.throws(() => startAgentJob({ sourceId: 'duplicate-task-id', goal: 'Build feature', roadmapPhases: duplicateTasks as never }), /task ids must be unique/)
    const duplicatePhases = [...makeRoadmap(['running']), ...makeRoadmap(['pending'])]
    assert.throws(() => startAgentJob({ sourceId: 'duplicate-phase-id', goal: 'Build feature', roadmapPhases: duplicatePhases as never }), /phase ids must be unique/)
  } finally {
    if (previousConfigDir === undefined) delete process.env.WORKBENCH_CONFIG_DIR
    else process.env.WORKBENCH_CONFIG_DIR = previousConfigDir
    fs.rmSync(configDir, { recursive: true, force: true })
  }
})
