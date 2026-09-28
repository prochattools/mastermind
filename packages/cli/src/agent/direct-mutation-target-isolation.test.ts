import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import type { PortableExecutionContext } from '../../../../apps/web/src/lib/actions/portable-operation-dispatcher'

type DirectMutation = typeof import('./portable-mutation-handlers').executeWorkbenchFileChangeMutation
let directMutation: DirectMutation | undefined

type Fixture = {
  sourceId: string
  sourceRoot: string
  trackedTarget: string
  unrelatedPath: string
  configDir: string
  head: string
  writeIndexRevision: (revision?: string) => void
}

async function withFixture(run: (fixture: Fixture) => void | Promise<void>): Promise<void> {
  const priorWorkbenchConfigDir = process.env.WORKBENCH_CONFIG_DIR
  const priorMastermindConfigDir = process.env.MASTERMIND_CONFIG_DIR
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mastermind-direct-write-config-'))
  const sourceRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mastermind-direct-write-source-'))
  const sourceId = 'fixture-direct-write'
  const trackedTarget = path.join(sourceRoot, 'docs', 'product', 'target.md')
  const unrelatedPath = path.join(sourceRoot, 'README.md')

  process.env.WORKBENCH_CONFIG_DIR = configDir
  process.env.MASTERMIND_CONFIG_DIR = configDir

  try {
    execFileSync('git', ['init', '-q'], { cwd: sourceRoot })
    execFileSync('git', ['config', 'user.email', 'direct-write@example.invalid'], { cwd: sourceRoot })
    execFileSync('git', ['config', 'user.name', 'Direct Write Regression'], { cwd: sourceRoot })
    fs.mkdirSync(path.dirname(trackedTarget), { recursive: true })
    fs.mkdirSync(path.join(sourceRoot, 'src'), { recursive: true })
    fs.mkdirSync(path.join(sourceRoot, 'src', 'legacy-catalog'), { recursive: true })
    fs.mkdirSync(path.join(sourceRoot, 'tests'), { recursive: true })
    fs.mkdirSync(path.join(sourceRoot, 'docs', 'obsolete'), { recursive: true })
    fs.mkdirSync(path.join(sourceRoot, 'notes'), { recursive: true })
    fs.mkdirSync(path.join(sourceRoot, 'config'), { recursive: true })
    fs.writeFileSync(trackedTarget, 'target before\n', 'utf8')
    fs.writeFileSync(unrelatedPath, 'unrelated before\n', 'utf8')
    fs.writeFileSync(path.join(sourceRoot, 'package.json'), '{"name":"fixture-app","private":true,"type":"module","scripts":{"test":"node --test"}}\n', 'utf8')
    fs.writeFileSync(path.join(sourceRoot, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n', 'utf8')
    fs.writeFileSync(path.join(sourceRoot, 'src', 'index.ts'), 'export const value = "before"\n', 'utf8')
    fs.writeFileSync(path.join(sourceRoot, 'src', 'legacy-catalog', 'README.md'), '# Legacy catalog\n', 'utf8')
    fs.writeFileSync(path.join(sourceRoot, 'src', 'move-source.ts'), 'export const moved = true\n', 'utf8')
    fs.writeFileSync(path.join(sourceRoot, 'src', 'rename-source.ts'), 'export const renamed = true\n', 'utf8')
    fs.writeFileSync(path.join(sourceRoot, 'tests', 'index.test.ts'), 'import assert from "node:assert/strict"\nimport test from "node:test"\nimport { value } from "../src/index.ts"\ntest("catalog feature builds its app entry", () => assert.equal(value, "built"))\n', 'utf8')
    fs.writeFileSync(path.join(sourceRoot, 'docs', 'obsolete', 'old.md'), 'obsolete implementation notes\n', 'utf8')
    fs.writeFileSync(path.join(sourceRoot, 'notes', 'owner-local.md'), 'owner baseline\n', 'utf8')
    fs.writeFileSync(path.join(sourceRoot, 'config', 'api_keys.json'), '{"fixture":"placeholder"}\n', 'utf8')
    fs.symlinkSync('api_keys.json', path.join(sourceRoot, 'config', 'app-settings.json'), 'file')
    fs.writeFileSync(path.join(sourceRoot, '.gitignore'), '', 'utf8')
    execFileSync('git', ['add', '--force', 'config/api_keys.json', 'config/app-settings.json', '.gitignore', 'README.md', 'docs/product/target.md', 'package.json', 'tsconfig.json', 'src/index.ts', 'src/legacy-catalog/README.md', 'src/move-source.ts', 'src/rename-source.ts', 'tests/index.test.ts', 'docs/obsolete/old.md', 'notes/owner-local.md'], { cwd: sourceRoot })
    execFileSync('git', ['commit', '-qm', 'fixture: direct write target isolation'], { cwd: sourceRoot })
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: sourceRoot, encoding: 'utf8' }).trim()

    fs.writeFileSync(path.join(configDir, 'config.json'), JSON.stringify({
      userId: 'direct-write-regression',
      deviceId: 'direct-write-regression-device',
      deviceToken: 'direct-write-regression-token',
      apiBaseUrl: 'http://127.0.0.1:1',
      mode: 'read_create_append',
      allowedExtensions: [],
      ignorePatterns: [],
      activeSourcesMode: 'single',
      activeSourceIds: [sourceId],
      sources: [{ id: sourceId, label: 'Direct write fixture', path: sourceRoot, enabled: true }]
    }), 'utf8')

    const writeIndexRevision = (revision = head) => {
      fs.writeFileSync(path.join(configDir, 'index-state.json'), JSON.stringify({
        [sourceId]: { indexStatus: 'ready', indexed: true, sourceRevision: revision }
      }), 'utf8')
    }
    writeIndexRevision()
    await run({ sourceId, sourceRoot, trackedTarget, unrelatedPath, configDir, head, writeIndexRevision })
  } finally {
    if (priorWorkbenchConfigDir === undefined) delete process.env.WORKBENCH_CONFIG_DIR
    else process.env.WORKBENCH_CONFIG_DIR = priorWorkbenchConfigDir
    if (priorMastermindConfigDir === undefined) delete process.env.MASTERMIND_CONFIG_DIR
    else process.env.MASTERMIND_CONFIG_DIR = priorMastermindConfigDir
    fs.rmSync(configDir, { recursive: true, force: true })
    fs.rmSync(sourceRoot, { recursive: true, force: true })
  }
}

const actionContext: PortableExecutionContext = {
  caller: { ingress: 'native', client: 'native-http-ingress', origin: 'action' }
}

function mutate(fixture: Fixture, changeType: string, values: Record<string, unknown> = {}, context: PortableExecutionContext = actionContext) {
  assert.ok(directMutation, 'direct mutation handler must be loaded after fixture config is set')
  return directMutation({ sourceId: fixture.sourceId, changeType, ...values }, context)
}

function assertTargetIsolationBlock(run: () => unknown): void {
  assert.throws(run, (error: unknown) => error instanceof Error
    && error.message.includes('Mutation target paths already contain staged or unstaged changes')
    && (error as { code?: unknown }).code === 'policy_rejected')
}

test('direct file mutations isolate dirty targets without requiring a freshness override', async t => {
  const priorWorkbenchConfigDir = process.env.WORKBENCH_CONFIG_DIR
  const priorMastermindConfigDir = process.env.MASTERMIND_CONFIG_DIR
  const storeConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mastermind-direct-write-store-'))
  process.env.WORKBENCH_CONFIG_DIR = storeConfigDir
  process.env.MASTERMIND_CONFIG_DIR = storeConfigDir
  try {
    directMutation = (require('./portable-mutation-handlers') as typeof import('./portable-mutation-handlers')).executeWorkbenchFileChangeMutation

  await t.test('realistic authorized app supports nested builder operations and preserves unrelated work', () => withFixture(fixture => {
    const source = (relativePath: string) => path.join(fixture.sourceRoot, relativePath)
    fs.writeFileSync(source('notes/owner-local.md'), 'owner edit must survive\n', 'utf8')

    const mkdir = mutate(fixture, 'mkdir', { path: 'src/features/catalog', createParents: true })
    assert.equal(mkdir.statusCode, 200)
    const created = mutate(fixture, 'create', { path: 'src/features/catalog/index.ts', content: 'export const catalog = []\n' })
    assert.equal(created.statusCode, 200)
    const patched = mutate(fixture, 'patch', { path: 'src/index.ts', find: 'before', replace: 'built' })
    assert.equal(patched.statusCode, 200)
    const overwritten = mutate(fixture, 'overwrite', { path: 'tsconfig.json', content: '{"compilerOptions":{"strict":true,"noEmit":true}}\n' })
    assert.equal(overwritten.statusCode, 200)
    const appended = mutate(fixture, 'append', { path: 'README.md', content: 'Catalog feature added.' })
    assert.equal(appended.statusCode, 200)
    const generated = mutate(fixture, 'create', { path: 'generated/catalog-manifest.ts', content: 'export const generated = true\n' })
    assert.equal(generated.statusCode, 200)

    const moved = mutate(fixture, 'move', {
      from: 'src/move-source.ts',
      to: 'src/features/catalog/moved.ts'
    })
    assert.equal(moved.statusCode, 200)
    const renamed = mutate(fixture, 'rename', {
      from: 'src/rename-source.ts',
      to: 'src/features/catalog/renamed.ts'
    })
    assert.equal(renamed.statusCode, 200)

    const movedDirectory = mutate(fixture, 'move', {
      from: 'src/legacy-catalog',
      to: 'src/features/archive/catalog',
      createParents: true
    })
    assert.equal(movedDirectory.statusCode, 200)
    assert.equal((movedDirectory.body as { movedEntryType?: string }).movedEntryType, 'directory')
    const mkdirEmpty = mutate(fixture, 'mkdir', { path: 'tmp/empty', createParents: true })
    assert.equal(mkdirEmpty.statusCode, 200)
    const rmdir = mutate(fixture, 'rmdir', { path: 'tmp/empty' })
    assert.equal(rmdir.statusCode, 200)
    const deleted = mutate(fixture, 'delete_file', { path: 'docs/product/target.md' })
    assert.equal(deleted.statusCode, 200)
    const deletedDirectory = mutate(fixture, 'delete_directory', { path: 'docs/obsolete', confirmedByUser: true })
    assert.equal(deletedDirectory.statusCode, 200)

    const outside = mutate(fixture, 'create', { path: '../escaped.txt', content: 'must not escape', dryRun: true })
    assert.equal(outside.statusCode, 403)
    const secret = mutate(fixture, 'create', { path: '.env', content: 'must remain protected' })
    assert.equal(secret.statusCode, 403)

    assert.equal(fs.readFileSync(source('src/index.ts'), 'utf8'), 'export const value = "built"\n')
    assert.equal(fs.readFileSync(source('src/features/catalog/index.ts'), 'utf8'), 'export const catalog = []\n')
    assert.equal(fs.readFileSync(source('src/features/archive/catalog/README.md'), 'utf8'), '# Legacy catalog\n')
    assert.equal(fs.existsSync(source('src/move-source.ts')), false)
    assert.equal(fs.existsSync(source('src/features/catalog/moved.ts')), true)
    assert.equal(fs.existsSync(source('src/rename-source.ts')), false)
    assert.equal(fs.existsSync(source('src/features/catalog/renamed.ts')), true)
    assert.equal(fs.existsSync(source('docs/product/target.md')), false)
    assert.equal(fs.existsSync(source('docs/obsolete')), false)
    assert.equal(fs.existsSync(source('tmp/empty')), false)
    assert.equal(fs.existsSync(path.join(fixture.sourceRoot, '..', 'escaped.txt')), false)
    assert.equal(fs.existsSync(source('.env')), false)
    assert.equal(fs.readFileSync(source('notes/owner-local.md'), 'utf8'), 'owner edit must survive\n')
    execFileSync('node', ['--test'], { cwd: fixture.sourceRoot, encoding: 'utf8', stdio: 'pipe' })
    execFileSync('git', ['diff', '--check'], { cwd: fixture.sourceRoot, stdio: 'pipe' })
    const changedPaths = execFileSync('git', ['status', '--short', '--untracked-files=all'], { cwd: fixture.sourceRoot, encoding: 'utf8' })
    assert(changedPaths.includes('notes/owner-local.md'))
    assert(changedPaths.includes('src/features/catalog/index.ts'))
    assert(changedPaths.includes('D  docs/product/target.md') || changedPaths.includes(' D docs/product/target.md'))
  }))

  await t.test('unrelated dirty file plus clean tracked target allows patch', () => withFixture(fixture => {
    fs.writeFileSync(fixture.unrelatedPath, 'unrelated changed\n', 'utf8')
    const result = mutate(fixture, 'patch', { path: 'docs/product/target.md', find: 'before', replace: 'patched' })
    assert.equal(result.statusCode, 200)
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target patched\n')
  }))

  await t.test('unrelated dirty file plus clean tracked target allows overwrite', () => withFixture(fixture => {
    fs.writeFileSync(fixture.unrelatedPath, 'unrelated changed\n', 'utf8')
    const result = mutate(fixture, 'overwrite', { path: 'docs/product/target.md', content: 'overwritten\n' })
    assert.equal(result.statusCode, 200)
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'overwritten\n')
  }))

  await t.test('unrelated staged file plus clean tracked target allows patch', () => withFixture(fixture => {
    fs.writeFileSync(fixture.unrelatedPath, 'unrelated staged\n', 'utf8')
    execFileSync('git', ['add', 'README.md'], { cwd: fixture.sourceRoot })
    const result = mutate(fixture, 'patch', { path: 'docs/product/target.md', find: 'before', replace: 'patched' })
    assert.equal(result.statusCode, 200)
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target patched\n')
  }))

  await t.test('dirty tracked target blocks patch', () => withFixture(fixture => {
    fs.writeFileSync(fixture.trackedTarget, 'target locally changed\n', 'utf8')
    assertTargetIsolationBlock(() => mutate(fixture, 'patch', { path: 'docs/product/target.md', find: 'locally', replace: 'overwritten' }))
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target locally changed\n')
  }))

  await t.test('dirty tracked target blocks overwrite', () => withFixture(fixture => {
    fs.writeFileSync(fixture.trackedTarget, 'target locally changed\n', 'utf8')
    assertTargetIsolationBlock(() => mutate(fixture, 'overwrite', { path: 'docs/product/target.md', content: 'must not replace\n' }))
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target locally changed\n')
  }))

  await t.test('staged tracked target blocks patch', () => withFixture(fixture => {
    fs.writeFileSync(fixture.trackedTarget, 'target staged change\n', 'utf8')
    execFileSync('git', ['add', 'docs/product/target.md'], { cwd: fixture.sourceRoot })
    assertTargetIsolationBlock(() => mutate(fixture, 'patch', { path: 'docs/product/target.md', find: 'staged', replace: 'overwritten' }))
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target staged change\n')
  }))

  await t.test('untracked existing target blocks patch and overwrite', () => withFixture(fixture => {
    const untrackedTarget = path.join(fixture.sourceRoot, 'docs', 'product', 'untracked.md')
    fs.writeFileSync(untrackedTarget, 'untracked target\n', 'utf8')
    assertTargetIsolationBlock(() => mutate(fixture, 'patch', { path: 'docs/product/untracked.md', find: 'target', replace: 'patched' }))
    assertTargetIsolationBlock(() => mutate(fixture, 'overwrite', { path: 'docs/product/untracked.md', content: 'must not replace\n' }))
    assert.equal(fs.readFileSync(untrackedTarget, 'utf8'), 'untracked target\n')
  }))

  await t.test('tracked in-repository symlink cannot hide a dirty target from overwrite isolation', () => withFixture(fixture => {
    const aliasPath = path.join(fixture.sourceRoot, 'docs', 'product', 'target-alias.md')
    fs.symlinkSync('target.md', aliasPath, 'file')
    execFileSync('git', ['add', '--', 'docs/product/target-alias.md'], { cwd: fixture.sourceRoot })
    execFileSync('git', ['commit', '-qm', 'fixture: tracked target alias'], { cwd: fixture.sourceRoot })
    fixture.writeIndexRevision(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.sourceRoot, encoding: 'utf8' }).trim())
    fs.writeFileSync(fixture.trackedTarget, 'owner dirty target\n', 'utf8')

    assertTargetIsolationBlock(() => mutate(fixture, 'overwrite', {
      path: 'docs/product/target-alias.md',
      content: 'must not replace owner work\n'
    }))
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'owner dirty target\n')
  }))

  await t.test('ignored existing target blocks patch and overwrite', () => withFixture(fixture => {
    const ignoredTarget = path.join(fixture.sourceRoot, 'docs', 'product', 'ignored.md')
    fs.writeFileSync(path.join(fixture.sourceRoot, '.gitignore'), 'docs/product/ignored.md\n', 'utf8')
    fs.writeFileSync(ignoredTarget, 'ignored target\n', 'utf8')
    assertTargetIsolationBlock(() => mutate(fixture, 'patch', { path: 'docs/product/ignored.md', find: 'target', replace: 'patched' }))
    assertTargetIsolationBlock(() => mutate(fixture, 'overwrite', { path: 'docs/product/ignored.md', content: 'must not replace\n' }))
    assert.equal(fs.readFileSync(ignoredTarget, 'utf8'), 'ignored target\n')
  }))

  await t.test('move checks both source and destination paths', () => withFixture(fixture => {
    const destination = path.join(fixture.sourceRoot, 'docs', 'product', 'destination.md')
    fs.writeFileSync(destination, 'preexisting destination\n', 'utf8')
    assertTargetIsolationBlock(() => mutate(fixture, 'move', {
      from: 'docs/product/target.md',
      to: 'docs/product/destination.md',
      overwrite: true,
      confirmedByUser: true
    }))
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target before\n')
    assert.equal(fs.readFileSync(destination, 'utf8'), 'preexisting destination\n')
  }))

  await t.test('moving a directory blocks protected descendants before renaming', () => withFixture(fixture => {
    const protectedDirectory = path.join(fixture.sourceRoot, 'src', 'protected-catalog', 'secrets')
    fs.mkdirSync(protectedDirectory, { recursive: true })
    fs.writeFileSync(path.join(protectedDirectory, 'example.txt'), 'fixture placeholder, not a credential\n', 'utf8')
    execFileSync('git', ['add', '--', 'src/protected-catalog/secrets/example.txt'], { cwd: fixture.sourceRoot })
    execFileSync('git', ['commit', '-qm', 'fixture: track protected-path move guard'], { cwd: fixture.sourceRoot })
    fixture.writeIndexRevision(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.sourceRoot, encoding: 'utf8' }).trim())

    const result = mutate(fixture, 'move', {
      from: 'src/protected-catalog',
      to: 'src/archive/protected-catalog',
      createParents: true
    })
    assert.equal(result.statusCode, 403)
    assert.equal((result.body as { protectedPath?: string }).protectedPath, 'src/protected-catalog/secrets')
    assert.equal(fs.existsSync(path.join(fixture.sourceRoot, 'src', 'protected-catalog', 'secrets', 'example.txt')), true)
    assert.equal(fs.existsSync(path.join(fixture.sourceRoot, 'src', 'archive', 'protected-catalog')), false)
  }))

  await t.test('moving a directory with Prisma migrations requires explicit confirmation', () => withFixture(fixture => {
    const migrationPath = path.join(fixture.sourceRoot, 'prisma', 'migrations', '001_init', 'migration.sql')
    fs.mkdirSync(path.dirname(migrationPath), { recursive: true })
    fs.writeFileSync(migrationPath, 'CREATE TABLE fixture (id integer);\n', 'utf8')
    execFileSync('git', ['add', '--', 'prisma/migrations/001_init/migration.sql'], { cwd: fixture.sourceRoot })
    execFileSync('git', ['commit', '-qm', 'fixture: tracked Prisma migration'], { cwd: fixture.sourceRoot })
    fixture.writeIndexRevision(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.sourceRoot, encoding: 'utf8' }).trim())

    const request = { from: 'prisma', to: 'archive-prisma', createParents: true }
    const needsConfirmation = mutate(fixture, 'move', request)
    assert.equal(needsConfirmation.statusCode, 403)
    assert.equal(needsConfirmation.body.status, 'needs_confirmation', JSON.stringify(needsConfirmation.body))
    assert.equal(needsConfirmation.body.requiresConfirmation, true)
    assert.equal(fs.existsSync(migrationPath), true)
    assert.equal(fs.existsSync(path.join(fixture.sourceRoot, 'archive-prisma')), false)

    const confirmed = mutate(fixture, 'move', { ...request, confirmationToken: needsConfirmation.body.confirmationToken })
    assert.equal(confirmed.statusCode, 200)
    assert.equal(fs.existsSync(path.join(fixture.sourceRoot, 'archive-prisma', 'migrations', '001_init', 'migration.sql')), true)
  }))

  await t.test('moving a clean directory over the Prisma migrations directory requires explicit confirmation', () => withFixture(fixture => {
    const candidatePath = path.join(fixture.sourceRoot, 'src', 'migration-candidate', 'seed.txt')
    const migrationsPath = path.join(fixture.sourceRoot, 'prisma', 'migrations')
    fs.mkdirSync(path.dirname(candidatePath), { recursive: true })
    fs.writeFileSync(candidatePath, 'candidate migration content\n', 'utf8')
    execFileSync('git', ['add', '--', 'src/migration-candidate/seed.txt'], { cwd: fixture.sourceRoot })
    execFileSync('git', ['commit', '-qm', 'fixture: clean migration candidate'], { cwd: fixture.sourceRoot })
    fixture.writeIndexRevision(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.sourceRoot, encoding: 'utf8' }).trim())
    fs.mkdirSync(migrationsPath, { recursive: true })

    const request = { from: 'src/migration-candidate', to: 'prisma/migrations', overwrite: true }
    const needsConfirmation = mutate(fixture, 'move', request)
    assert.equal(needsConfirmation.statusCode, 403)
    assert.equal(needsConfirmation.body.status, 'needs_confirmation', JSON.stringify(needsConfirmation.body))
    assert.equal(needsConfirmation.body.requiresConfirmation, true)
    assert.equal(fs.existsSync(candidatePath), true)
    assert.equal(fs.readdirSync(migrationsPath).length, 0)

    const confirmed = mutate(fixture, 'move', { ...request, confirmationToken: needsConfirmation.body.confirmationToken })
    assert.equal(confirmed.statusCode, 200)
    assert.equal(fs.existsSync(candidatePath), false)
    assert.equal(fs.readFileSync(path.join(migrationsPath, 'seed.txt'), 'utf8'), 'candidate migration content\n')
  }))

  await t.test('renaming a clean directory over the Prisma migrations directory accepts its exact confirmation', () => withFixture(fixture => {
    const candidatePath = path.join(fixture.sourceRoot, 'src', 'migration-candidate', 'seed.txt')
    const migrationsPath = path.join(fixture.sourceRoot, 'prisma', 'migrations')
    fs.mkdirSync(path.dirname(candidatePath), { recursive: true })
    fs.writeFileSync(candidatePath, 'candidate migration content\n', 'utf8')
    execFileSync('git', ['add', '--', 'src/migration-candidate/seed.txt'], { cwd: fixture.sourceRoot })
    execFileSync('git', ['commit', '-qm', 'fixture: clean migration candidate'], { cwd: fixture.sourceRoot })
    fixture.writeIndexRevision(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.sourceRoot, encoding: 'utf8' }).trim())
    fs.mkdirSync(migrationsPath, { recursive: true })

    const request = { from: 'src/migration-candidate', to: 'prisma/migrations', overwrite: true }
    const needsConfirmation = mutate(fixture, 'rename', request)
    assert.equal(needsConfirmation.statusCode, 403)
    assert.equal(needsConfirmation.body.status, 'needs_confirmation', JSON.stringify(needsConfirmation.body))
    assert.equal(needsConfirmation.body.requiresConfirmation, true)
    assert.equal(fs.existsSync(candidatePath), true)
    assert.equal(fs.readdirSync(migrationsPath).length, 0)

    const confirmed = mutate(fixture, 'rename', { ...request, confirmationToken: needsConfirmation.body.confirmationToken })
    assert.equal(confirmed.statusCode, 200)
    assert.equal(fs.existsSync(candidatePath), false)
    assert.equal(fs.readFileSync(path.join(migrationsPath, 'seed.txt'), 'utf8'), 'candidate migration content\n')
  }))

  await t.test('renaming a tracked directory preserves nested project files', () => withFixture(fixture => {
    const result = mutate(fixture, 'rename', {
      from: 'src/legacy-catalog',
      to: 'src/features/catalog',
      createParents: true
    })
    assert.equal(result.statusCode, 200)
    assert.equal((result.body as { movedEntryType?: string }).movedEntryType, 'directory')
    assert.equal(fs.existsSync(path.join(fixture.sourceRoot, 'src', 'legacy-catalog')), false)
    assert.equal(fs.readFileSync(path.join(fixture.sourceRoot, 'src', 'features', 'catalog', 'README.md'), 'utf8'), '# Legacy catalog\n')
  }))

  await t.test('move cannot target protected secret paths', () => withFixture(fixture => {
    const result = mutate(fixture, 'move', {
      from: 'docs/product/target.md',
      to: '.env',
      confirmedByUser: true
    })
    assert.equal(result.statusCode, 403)
    assert.equal((result.body.error as { code?: string }).code, 'SECRET_PATH_BLOCKED')
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target before\n')
    assert.equal(fs.existsSync(path.join(fixture.sourceRoot, '.env')), false)
  }))

  await t.test('move cannot target a symlink that resolves outside the repository', () => withFixture(fixture => {
    const outsideRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'mastermind-move-outside-'))
    try {
      fs.symlinkSync(outsideRoot, path.join(fixture.sourceRoot, 'external-link'), 'dir')
      const result = mutate(fixture, 'move', {
        from: 'docs/product/target.md',
        to: 'external-link/moved.md',
        confirmedByUser: true
      })
      assert.equal(result.statusCode, 403)
      assert.equal((result.body.error as { code?: string }).code, 'PATH_TRAVERSAL_BLOCKED')
      assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target before\n')
      assert.equal(fs.existsSync(path.join(outsideRoot, 'moved.md')), false)
    } finally {
      fs.rmSync(outsideRoot, { recursive: true, force: true })
    }
  }))

  await t.test('recursive directory deletion preserves protected descendants', () => withFixture(fixture => {
    const protectedPath = path.join(fixture.sourceRoot, 'docs', 'product', 'cleanup', 'nested', '.env')
    fs.mkdirSync(path.dirname(protectedPath), { recursive: true })
    fs.writeFileSync(protectedPath, 'fixture-only placeholder\n', 'utf8')
    execFileSync('git', ['add', '--force', 'docs/product/cleanup/nested/.env'], { cwd: fixture.sourceRoot })
    execFileSync('git', ['commit', '-qm', 'fixture: protected descendant'], { cwd: fixture.sourceRoot })
    fixture.writeIndexRevision(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: fixture.sourceRoot, encoding: 'utf8' }).trim())

    const result = mutate(fixture, 'delete_directory', {
      path: 'docs/product/cleanup',
      confirmedByUser: true
    })
    assert.equal(result.statusCode, 403)
    assert.equal((result.body.error as { code?: string }).code, 'SECRET_PATH_BLOCKED')
    assert.equal(fs.readFileSync(protectedPath, 'utf8'), 'fixture-only placeholder\n')
  }))

  await t.test('unrelated dirty file plus absent create target allows create', () => withFixture(fixture => {
    fs.writeFileSync(fixture.unrelatedPath, 'unrelated changed\n', 'utf8')
    const newTarget = path.join(fixture.sourceRoot, 'docs', 'product', 'new.md')
    const result = mutate(fixture, 'create', { path: 'docs/product/new.md', content: 'new file\n' })
    assert.equal(result.statusCode, 200)
    assert.equal(fs.readFileSync(newTarget, 'utf8'), 'new file\n')
  }))

  await t.test('clean repository and clean target allows patch', () => withFixture(fixture => {
    const result = mutate(fixture, 'patch', { path: 'docs/product/target.md', find: 'before', replace: 'clean' })
    assert.equal(result.statusCode, 200)
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target clean\n')
  }))

  await t.test('stale indexed revision remains blocked', () => withFixture(fixture => {
    fixture.writeIndexRevision('stale-indexed-revision')
    assert.throws(() => mutate(fixture, 'patch', { path: 'docs/product/target.md', find: 'before', replace: 'stale', confirmedByUser: true }),
      /Mutation requires fresh repository context/)
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target before\n')
  }))

  await t.test('unavailable index state remains blocked', () => withFixture(fixture => {
    fs.rmSync(path.join(fixture.configDir, 'index-state.json'))
    assert.throws(() => mutate(fixture, 'patch', { path: 'docs/product/target.md', find: 'before', replace: 'unavailable' }),
      /Mutation requires (fresh repository context|an available, known repository state)/)
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target before\n')
  }))

  await t.test('protected path remains blocked', () => withFixture(fixture => {
    const result = mutate(fixture, 'overwrite', { path: '.env', content: 'protected\n' })
    assert.equal(result.statusCode, 403)
    assert.equal((result.body.error as { code?: string }).code, 'SECRET_PATH_BLOCKED')
    assert.equal(fs.existsSync(path.join(fixture.sourceRoot, '.env')), false)
  }))

  await t.test('symlink aliases to secret files remain blocked for writes', () => withFixture(fixture => {
    const before = fs.readFileSync(path.join(fixture.sourceRoot, 'config', 'api_keys.json'), 'utf8')
    const result = mutate(fixture, 'overwrite', { path: 'config/app-settings.json', content: 'must not replace secret material\n' })
    assert.equal(result.statusCode, 403)
    assert.equal(fs.readFileSync(path.join(fixture.sourceRoot, 'config', 'api_keys.json'), 'utf8'), before)
  }))

  await t.test('routine project-file deletion does not require a second confirmation', () => withFixture(fixture => {
    const deleted = mutate(fixture, 'delete_file', { path: 'docs/product/target.md' })
    assert.equal(deleted.statusCode, 200)
    assert.equal(fs.existsSync(fixture.trackedTarget), false)
  }))

  await t.test('recursive directory deletion still requires explicit confirmation', () => withFixture(fixture => {
    const missingConfirmation = mutate(fixture, 'delete_directory', { path: 'docs/obsolete' })
    assert.equal(missingConfirmation.statusCode, 403)
    assert.equal(missingConfirmation.body.status, 'needs_confirmation')
    assert.equal(missingConfirmation.body.requiresConfirmation, true)
    assert.equal(fs.existsSync(path.join(fixture.sourceRoot, 'docs/obsolete/old.md')), true)

    const confirmed = mutate(fixture, 'delete_directory', { path: 'docs/obsolete', confirmedByUser: true })
    assert.equal(confirmed.statusCode, 200)
    assert.equal(fs.existsSync(path.join(fixture.sourceRoot, 'docs/obsolete')), false)
  }))

  await t.test('caller without trusted Action origin keeps existing repository-wide freshness gate', () => withFixture(fixture => {
    fs.writeFileSync(fixture.unrelatedPath, 'unrelated changed\n', 'utf8')
    assert.throws(() => mutate(fixture, 'patch', {
      path: 'docs/product/target.md',
      find: 'before',
      replace: 'not-written'
    }, { caller: { ingress: 'native', client: 'native-http-ingress' } }),
    /Mutation requires fresh repository context/)
    assert.equal(fs.readFileSync(fixture.trackedTarget, 'utf8'), 'target before\n')
  }))
  } finally {
    directMutation = undefined
    if (priorWorkbenchConfigDir === undefined) delete process.env.WORKBENCH_CONFIG_DIR
    else process.env.WORKBENCH_CONFIG_DIR = priorWorkbenchConfigDir
    if (priorMastermindConfigDir === undefined) delete process.env.MASTERMIND_CONFIG_DIR
    else process.env.MASTERMIND_CONFIG_DIR = priorMastermindConfigDir
    fs.rmSync(storeConfigDir, { recursive: true, force: true })
  }
})
