import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { upsertIndexState, flushIndexStateOnShutdown } from './index-state'
import { ensureWorkbenchActionRun } from './agent-jobs'
import { getPendingApprovalIntent } from './workbench-approval-intents'
import { executeWorkbenchCommandMutation } from './portable-mutation-handlers'

test('Git command without a persisted exact decision requests approval before staging', async () => {
  const previousConfigDir = process.env.WORKBENCH_CONFIG_DIR
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-command-approval-config-'))
  const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench-command-approval-source-'))
  const sourceId = 'command-approval-fixture'
  process.env.WORKBENCH_CONFIG_DIR = configDir

  try {
    execFileSync('git', ['init', '-q'], { cwd: sourceRoot })
    execFileSync('git', ['config', 'user.email', 'command-approval@example.invalid'], { cwd: sourceRoot })
    execFileSync('git', ['config', 'user.name', 'Command Approval Regression'], { cwd: sourceRoot })
    fs.writeFileSync(path.join(sourceRoot, 'README.md'), '# initial\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: sourceRoot })
    execFileSync('git', ['commit', '-qm', 'fixture: initial'], { cwd: sourceRoot })
    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
      userId: 'command-approval',
      deviceId: 'command-approval-device',
      deviceToken: 'command-approval-token',
      apiBaseUrl: 'http://127.0.0.1:1',
      mode: 'read_create_append',
      allowedExtensions: [],
      ignorePatterns: [],
      activeSourcesMode: 'single',
      activeSourceIds: [sourceId],
      sources: [{ id: sourceId, label: 'Approval fixture', path: sourceRoot, enabled: true }]
    }), 'utf8')
    upsertIndexState(sourceId, {
      indexStatus: 'ready',
      indexed: true,
      sourceRevision: execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8' }).trim(),
      lastIndexedAt: new Date().toISOString()
    })
    flushIndexStateOnShutdown()

    const binding = ensureWorkbenchActionRun({ sourceId, goal: 'Stage one reviewed fixture file', requestId: 'approval-regression-start' })
    const result = await executeWorkbenchCommandMutation({
      version: 2,
      sessionId: binding.sessionId,
      command: { sourceId, commandKind: 'git_add_paths', paths: ['README.md'], confirmedByUser: true }
    }, { sourceId, sessionId: binding.sessionId, requestId: 'approval-regression-stage' })

    assert.equal(result.statusCode, 403)
    assert.equal(result.body.status, 'needs_confirmation')
    assert.equal(result.body.requiresConfirmation, true)
    assert.equal(result.body.operation, 'git_add_paths')
    assert.equal(execFileSync('git', ['diff', '--cached', '--name-only'], { cwd: sourceRoot, encoding: 'utf8' }).trim(), '')
    assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: sourceRoot, encoding: 'utf8' }).trim(), '')

    const approvalId = result.body.approvalId
    assert.equal(typeof approvalId, 'string')
    const approval = getPendingApprovalIntent(approvalId as string)
    assert.ok(approval && !('ok' in approval))
    assert.equal(approval.status, 'pending')
    assert.equal(approval.operationKind, 'command:git_add_paths')
    assert.equal(approval.requestDigest.length, 64)
  } finally {
    if (previousConfigDir === undefined) delete process.env.WORKBENCH_CONFIG_DIR
    else process.env.WORKBENCH_CONFIG_DIR = previousConfigDir
    fs.rmSync(configDir, { recursive: true, force: true })
    fs.rmSync(sourceRoot, { recursive: true, force: true })
  }
})
