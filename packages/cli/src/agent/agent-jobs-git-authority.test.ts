import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'

const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mastermind-git-authority-'))
const previousConfigDir = process.env.WORKBENCH_CONFIG_DIR

test('Git delivery authority defaults off and legacy implicit grants are durably downgraded', async () => {
  process.env.WORKBENCH_CONFIG_DIR = configDir
  try {
    const { listAgentJobs, startAgentJob } = await import('./agent-jobs')
    const defaultJob = startAgentJob({ sourceId: 'git-authority-default', goal: 'Build a test feature' })
    assert.equal(defaultJob.gitAuthorityExplicit, true)
    assert.equal(defaultJob.autoCommit, false)
    assert.equal(defaultJob.autoPush, false)

    const explicitlyAuthorizedJob = startAgentJob({
      sourceId: 'git-authority-explicit',
      goal: 'Build and deliver a test feature',
      autoCommit: true,
      autoPush: true,
      pushAuthority: {
        remote: 'origin',
        branch: 'release/test',
        localBranch: 'main',
        remoteUrlSha256: 'a'.repeat(64)
      }
    })
    assert.equal(explicitlyAuthorizedJob.autoCommit, true)
    assert.equal(explicitlyAuthorizedJob.autoPush, true)

    const storePath = path.join(configDir, 'agent-jobs.json')
    const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8')) as {
      version: number
      runSchemaVersion: number
      updatedAt: string
      jobs: Array<Record<string, unknown>>
    }
    const legacyJob: Record<string, unknown> = { ...persisted.jobs[0], autoCommit: true, autoPush: true }
    delete legacyJob.gitAuthorityExplicit
    fs.writeFileSync(storePath, JSON.stringify({
      version: persisted.version,
      runSchemaVersion: persisted.runSchemaVersion,
      updatedAt: new Date().toISOString(),
      jobs: [legacyJob]
    }))

    const migrated = listAgentJobs()
    assert.equal(migrated.length, 1)
    assert.equal(migrated[0]?.autoCommit, false)
    assert.equal(migrated[0]?.autoPush, false)
    assert.equal(migrated[0]?.gitAuthorityExplicit, true)

    const migratedStore = JSON.parse(fs.readFileSync(storePath, 'utf8')) as { jobs: Array<Record<string, unknown>> }
    assert.equal(migratedStore.jobs[0]?.autoCommit, false)
    assert.equal(migratedStore.jobs[0]?.autoPush, false)
    assert.equal(migratedStore.jobs[0]?.gitAuthorityExplicit, true)
  } finally {
    if (previousConfigDir === undefined) delete process.env.WORKBENCH_CONFIG_DIR
    else process.env.WORKBENCH_CONFIG_DIR = previousConfigDir
    fs.rmSync(configDir, { recursive: true, force: true })
  }
})
