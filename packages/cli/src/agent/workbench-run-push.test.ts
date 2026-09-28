import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { remoteBranchHeadForPush } from './workbench-run-push'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mastermind-push-url-'))
const sourceRoot = path.join(root, 'source')
const fetchRemote = path.join(root, 'fetch.git')
const pushRemote = path.join(root, 'push.git')

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

after(() => fs.rmSync(root, { recursive: true, force: true }))

test('checks the configured push URL instead of the distinct fetch URL', () => {
  fs.mkdirSync(sourceRoot, { recursive: true })
  git(root, 'init', '--bare', '-q', fetchRemote)
  git(root, 'init', '--bare', '-q', pushRemote)
  git(sourceRoot, 'init', '-q')
  git(sourceRoot, 'config', 'user.email', 'push-url-test@example.invalid')
  git(sourceRoot, 'config', 'user.name', 'Push URL Test')
  fs.writeFileSync(path.join(sourceRoot, 'README.md'), 'fetch version\n')
  git(sourceRoot, 'add', 'README.md')
  git(sourceRoot, 'commit', '-qm', 'fixture: fetch version')
  const fetchCommit = git(sourceRoot, 'rev-parse', 'HEAD')
  git(sourceRoot, 'remote', 'add', 'origin', fetchRemote)
  git(sourceRoot, 'push', 'origin', 'HEAD:refs/heads/main')

  fs.writeFileSync(path.join(sourceRoot, 'README.md'), 'push version\n')
  git(sourceRoot, 'commit', '-am', 'fixture: push version')
  const pushCommit = git(sourceRoot, 'rev-parse', 'HEAD')
  git(sourceRoot, 'remote', 'set-url', '--push', 'origin', pushRemote)
  git(sourceRoot, 'push', 'origin', 'HEAD:refs/heads/main')

  assert.notEqual(fetchCommit, pushCommit)
  assert.equal(remoteBranchHeadForPush(sourceRoot, 'origin', 'main'), pushCommit)
})
