import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { after, test } from 'node:test'
import { createSourceIdentityResolver } from '@mastermind/shared'
import { readFile, listFolder, createFile, appendFile } from './vault'
import { isPathAllowed, isReadPathAllowed } from './permissions'
import { shouldIncludeEntry } from './safe-access'

const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mastermind-vault-read-'))
const sourceRoot = path.join(temporaryRoot, 'project')
const secondSourceRoot = path.join(temporaryRoot, 'project-second')
const outsideRoot = path.join(temporaryRoot, 'project-secrets')
const configRoot = path.join(temporaryRoot, 'config')
const priorMastermindConfigDir = process.env.MASTERMIND_CONFIG_DIR
const priorWorkbenchConfigDir = process.env.WORKBENCH_CONFIG_DIR

test('an exact configured source ID takes precedence over a legacy alias', () => {
  const resolveSourceIdentity = createSourceIdentityResolver()
  const resolution = resolveSourceIdentity('workbench', [
    { id: 'workbench', label: 'Owner Workbench' },
    { id: 'mastermind', label: 'Mastermind' }
  ])
  assert.deepEqual(resolution, { status: 'canonical', identity: { id: 'workbench', label: 'Owner Workbench' } })
})

fs.mkdirSync(path.join(sourceRoot, '.github', 'workflows'), { recursive: true })
fs.mkdirSync(path.join(sourceRoot, '.vscode'), { recursive: true })
fs.mkdirSync(path.join(sourceRoot, '.obsidian'), { recursive: true })
fs.mkdirSync(path.join(sourceRoot, 'node_modules', 'private'), { recursive: true })
fs.mkdirSync(path.join(sourceRoot, '.ssh'), { recursive: true })
fs.mkdirSync(path.join(sourceRoot, 'password-store'), { recursive: true })
fs.mkdirSync(path.join(sourceRoot, 'config'), { recursive: true })
fs.mkdirSync(secondSourceRoot, { recursive: true })
fs.mkdirSync(outsideRoot, { recursive: true })
fs.mkdirSync(configRoot, { recursive: true })
fs.writeFileSync(path.join(sourceRoot, '.github', 'workflows', 'config.yml'), 'safe config')
fs.writeFileSync(path.join(sourceRoot, '.vscode', 'settings.json'), '{}')
fs.writeFileSync(path.join(sourceRoot, '.env'), 'must not be read')
fs.writeFileSync(path.join(sourceRoot, '.env.local.example'), 'placeholder')
fs.writeFileSync(path.join(sourceRoot, '.gitignore'), 'node_modules')
fs.writeFileSync(path.join(sourceRoot, '.obsidian', 'workspace.json'), 'project state')
fs.writeFileSync(path.join(sourceRoot, 'node_modules', 'private', 'index.js'), 'dependency source')
fs.writeFileSync(path.join(sourceRoot, '.ssh', 'id_ed25519'), 'private key')
fs.writeFileSync(path.join(sourceRoot, 'server-private-key.pem'), 'private key')
fs.writeFileSync(path.join(sourceRoot, '.npmrc'), 'fixture-only placeholder')
fs.writeFileSync(path.join(sourceRoot, '.git-credentials'), 'fixture-only placeholder')
fs.writeFileSync(path.join(sourceRoot, 'config', 'api_keys.json'), '{"placeholder":true}')
fs.writeFileSync(path.join(sourceRoot, 'password-store', 'site.csv'), 'fixture-only placeholder')
fs.writeFileSync(path.join(outsideRoot, 'notes.txt'), 'outside source')
fs.symlinkSync(outsideRoot, path.join(sourceRoot, 'linked-outside'), 'dir')
fs.symlinkSync(path.join(outsideRoot, 'missing-target'), path.join(sourceRoot, 'linked-dangling'), 'file')
fs.symlinkSync(path.join(sourceRoot, '.env'), path.join(sourceRoot, 'config', 'env-alias.json'), 'file')
fs.writeFileSync(path.join(configRoot, 'config.json'), JSON.stringify({
  userId: 'test-user',
  deviceId: 'test-device',
  deviceToken: 'test-token',
  apiBaseUrl: 'http://localhost',
  vaultPath: sourceRoot,
  sources: [
    { id: 'project', label: 'Project', path: sourceRoot, enabled: true },
    { id: 'project-second', label: 'Second project', path: secondSourceRoot, enabled: true }
  ],
  mode: 'read_create_append',
  allowedExtensions: [],
  ignorePatterns: []
}))
process.env.MASTERMIND_CONFIG_DIR = configRoot
process.env.WORKBENCH_CONFIG_DIR = configRoot

after(() => {
  if (priorMastermindConfigDir === undefined) delete process.env.MASTERMIND_CONFIG_DIR
  else process.env.MASTERMIND_CONFIG_DIR = priorMastermindConfigDir
  if (priorWorkbenchConfigDir === undefined) delete process.env.WORKBENCH_CONFIG_DIR
  else process.env.WORKBENCH_CONFIG_DIR = priorWorkbenchConfigDir
  fs.rmSync(temporaryRoot, { recursive: true, force: true })
})

test('authorized project reads allow normal nested config and block credential material', async () => {
  for (const entry of ['.github', '.vscode', '.obsidian', 'node_modules', '.next', 'dist', 'build', 'coverage', 'generated']) {
    assert.equal(shouldIncludeEntry(entry), true, `${entry} is an in-project entry, not a credential boundary`)
  }
  for (const entry of ['.git', '.ssh', '.aws', '.env', '.envrc', '.git-credentials', 'secrets', 'credentials', 'password-store', '.npmrc', 'server.pem', 'credentials.json', 'api_keys.json']) {
    assert.equal(shouldIncludeEntry(entry), false, `${entry} must remain hidden by the credential/Git denylist`)
  }

  for (const filePath of [
    '.github/workflows/config.yml',
    '.vscode/settings.json',
    '.obsidian/workspace.json',
    'node_modules/private/index.js',
    '.gitignore',
    '.env.local.example'
  ]) {
    assert.equal(isReadPathAllowed(filePath), true, `${filePath} should be readable in the authorized root`)
    assert.equal(isPathAllowed(filePath), true, `${filePath} should be available to normal builder operations`)
  }

  for (const filePath of [
    '.env',
    '.envrc',
    '.env.production',
    '.git/config',
    '.ssh/id_ed25519',
    'secrets/api.json',
    'config/server-private-key.pem',
    'certs/signing.crt',
    'config/credentials.json',
    'config/api_keys.json',
    'password-store/site.csv',
    '.npmrc',
    '.git-credentials',
    '.private-config/oauth.json',
    '../project-secrets/secret.txt',
    'C:/outside/file.txt'
  ]) {
    assert.equal(isReadPathAllowed(filePath), false, `${filePath} must remain protected`)
  }

  assert.equal((await readFile('.github/workflows/config.yml', 'project')).content, 'safe config')
  assert.equal((await readFile('.vscode/settings.json', 'project')).content, '{}')
  assert.equal((await readFile('node_modules/private/index.js', 'project')).content, 'dependency source')
  assert.equal((await readFile('.env.local.example', 'project')).content, 'placeholder')
  await assert.rejects(readFile('.env', 'project'), /Access denied/)
  await assert.rejects(readFile('.ssh/id_ed25519', 'project'), /Access denied/)
  await assert.rejects(readFile('config/api_keys.json', 'project'), /Access denied/)
  await assert.rejects(readFile('password-store/site.csv', 'project'), /Access denied/)
  await assert.rejects(readFile('.npmrc', 'project'), /Access denied/)
  await assert.rejects(readFile('.git-credentials', 'project'), /Access denied/)
  await assert.rejects(readFile('config/env-alias.json', 'project'), /Access denied/)
  await assert.rejects(createFile('new-feature.md', 'ambiguous destination'), /explicit sourceId/)
  const created = await createFile('.vscode/extensions.json', '{"recommendations":[]}', 'project')
  assert.equal(created.created, true)
  assert.equal((await readFile('.vscode/extensions.json', 'project')).content, '{"recommendations":[]}')
  await createFile('shared.md', 'first source', 'project')
  await createFile('shared.md', 'second source', 'project-second')
  await assert.rejects(appendFile('shared.md', 'ambiguous write'), /ambiguous across enabled repositories/)
  await assert.rejects(createFile('linked-outside/created.txt', 'must stay in-root', 'project'), /outside source/)
  await assert.rejects(createFile('linked-dangling/created.txt', 'must not follow dangling links', 'project'), /outside source/)
  assert.equal(fs.existsSync(path.join(outsideRoot, 'created.txt')), false)

  const entries = await listFolder()
  assert.deepEqual(entries.map(entry => entry.path).sort(), [
    '.env.local.example', '.github', '.gitignore', '.obsidian', '.vscode', 'config', 'node_modules', 'shared.md'
  ])
  assert.deepEqual((await listFolder('.github')).map(entry => entry.path), ['.github/workflows'])
  await assert.rejects(listFolder('.git'), /Access denied/)
  await assert.rejects(listFolder('.ssh'), /Access denied/)
})

test('authorized project reads reject symlink and sibling-prefix escapes', async () => {
  await assert.rejects(readFile('linked-outside/notes.txt', 'project'), /outside source/)
  await assert.rejects(listFolder('linked-outside'), /outside source/)
  await assert.rejects(readFile('../project-secrets/secret.txt', 'project'), /Access denied/)
})
