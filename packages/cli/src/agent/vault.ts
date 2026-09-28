import fs from 'fs'
import { promises as fsp } from 'fs'
import path from 'path'
import { getVaultPath, getEnabledSources, getInboxSourceId } from './config'
import { isReadPathAllowed, validateReadPath, validateWritePath } from './permissions'
import { logToFile } from '../utils/logger'
import { verifyWrittenFile } from './write-verification'

export async function resolveSafePath(relativePath: string, sourceId?: string): Promise<string> {
  const validation = validateReadPath(relativePath)
  if (!validation.valid) throw new Error(validation.error)
  const normalized = path.normalize(relativePath.replace(/[\\/]/g, path.sep))
  if (path.isAbsolute(normalized) || normalized.split(path.sep).includes('..')) {
    throw new Error('Access denied. Path outside source.')
  }

  // If sourceId provided, resolve against that source specifically
  if (sourceId) {
    const sources = getEnabledSources({ includeIndexState: false })
    const source = sources.find(s => s.id === sourceId)
    if (!source) {
      throw new Error(`Source not found: ${sourceId}`)
    }

    return resolveAndValidateCanonicalPath(source.path, normalized, 'read')
  }

  // Fallback: try each enabled source until file is found
  const sources = getEnabledSources({ includeIndexState: false })
  for (const source of sources) {
    const resolved = path.resolve(source.path, normalized)
    if (!isWithinRoot(resolved, path.resolve(source.path))) continue
    try {
      fs.lstatSync(resolved)
      return resolveAndValidateCanonicalPath(source.path, normalized, 'read')
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    }
  }

  // No file found in any source; return first source for backward compatibility
  if (sources.length === 0) {
    return resolveAndValidateCanonicalPath(getVaultPath(), normalized, 'read')
  }

  if (sources.length === 1) return resolveAndValidateCanonicalPath(sources[0].path, normalized, 'read')

  // If still not found, throw
  throw new Error(`File not found in any enabled knowledge source: ${relativePath}`)
}

async function resolveSafeWritePath(relativePath: string, sourceId?: string): Promise<string> {
  const validation = validateWritePath(relativePath)
  if (!validation.valid) throw new Error(validation.error)
  const normalized = path.normalize(relativePath.replace(/[\\/]/g, path.sep))
  if (path.isAbsolute(normalized) || normalized.split(path.sep).includes('..')) throw new Error('Access denied. Path outside source.')

  const sources = getEnabledSources({ includeIndexState: false })
  if (sourceId) {
    const source = sources.find(item => item.id === sourceId)
    if (!source) throw new Error(`Source not found: ${sourceId}`)
    return resolveAndValidateCanonicalPath(source.path, normalized, 'write')
  }

  const matchingSources: typeof sources = []
  for (const source of sources) {
    const candidate = path.resolve(source.path, normalized)
    if (!isWithinRoot(candidate, path.resolve(source.path))) continue
    try {
      fs.lstatSync(candidate)
      matchingSources.push(source)
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
    }
  }

  if (sources.length === 0) return resolveAndValidateCanonicalPath(getVaultPath(), normalized, 'write')
  if (matchingSources.length === 1) return resolveAndValidateCanonicalPath(matchingSources[0]!.path, normalized, 'write')
  if (matchingSources.length > 1) throw new Error('Write destination is ambiguous across enabled repositories; provide an explicit sourceId.')
  if (sources.length === 1) return resolveAndValidateCanonicalPath(sources[0]!.path, normalized, 'write')
  throw new Error('Creating a file requires an explicit sourceId when multiple repositories are enabled.')
}

async function resolveAndValidateCanonicalPath(root: string, normalized: string, access: 'read' | 'write'): Promise<string> {
  const resolved = await resolveWithinRoot(root, normalized)
  const canonicalRoot = await fsp.realpath(root)
  const canonicalRelative = path.relative(canonicalRoot, resolved).split(path.sep).join('/')
  const validation = access === 'write' ? validateWritePath(canonicalRelative) : validateReadPath(canonicalRelative)
  if (!validation.valid) throw new Error(validation.error)
  return resolved
}

function isWithinRoot(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate)
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
}

async function resolveWithinRoot(root: string, normalized: string): Promise<string> {
  const canonicalRoot = await fsp.realpath(root)
  const candidate = path.resolve(canonicalRoot, normalized)
  if (!isWithinRoot(candidate, canonicalRoot)) throw new Error('Access denied. Path outside source.')

  let ancestor = candidate
  while (true) {
    let metadata: fs.Stats
    try {
      metadata = await fsp.lstat(ancestor)
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : ''
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw error
      const parent = path.dirname(ancestor)
      if (parent === ancestor) throw new Error('Access denied. Unable to resolve a safe parent directory.')
      ancestor = parent
      continue
    }
    try {
      const canonicalAncestor = await fsp.realpath(ancestor)
      if (!isWithinRoot(canonicalAncestor, canonicalRoot)) throw new Error('Access denied. Path outside source.')
      const canonicalCandidate = path.resolve(canonicalAncestor, path.relative(ancestor, candidate))
      if (!isWithinRoot(canonicalCandidate, canonicalRoot)) throw new Error('Access denied. Path outside source.')
      return canonicalCandidate
    } catch (error) {
      if (metadata.isSymbolicLink()) {
        const linkTarget = await fsp.readlink(ancestor)
        const resolvedTarget = path.resolve(path.dirname(ancestor), linkTarget)
        if (!isWithinRoot(resolvedTarget, canonicalRoot)) {
          throw new Error('Access denied. Path outside source.')
        }
        throw new Error('Access denied. Dangling symbolic links are not safe targets.')
      }
      throw error
    }
  }
}

async function resolveSafeReadPath(relativePath: string, sourceId?: string): Promise<string> {
  const normalized = path.normalize(relativePath.replace(/[\\/]/g, path.sep))
  if (path.isAbsolute(normalized) || normalized.split(path.sep).includes('..')) {
    throw new Error('Access denied. Path outside source.')
  }

  const sources = getEnabledSources({ includeIndexState: false })
  const selectedSources = sourceId ? sources.filter(source => source.id === sourceId) : sources
  if (sourceId && selectedSources.length === 0) throw new Error(`Source not found: ${sourceId}`)

  for (const source of selectedSources) {
    const candidate = path.resolve(source.path, normalized)
    if (!isWithinRoot(candidate, path.resolve(source.path))) continue
    if (!fs.existsSync(candidate)) continue
    return resolveAndValidateCanonicalPath(source.path, normalized, 'read')
  }

  if (sources.length === 0 && !sourceId) return resolveAndValidateCanonicalPath(getVaultPath(), normalized, 'read')
  if (!sourceId) throw new Error(`File not found in any enabled knowledge source: ${relativePath}`)
  return resolveAndValidateCanonicalPath(selectedSources[0].path, normalized, 'read')
}

export async function readFile(relativePath: string, sourceId?: string): Promise<{ path: string; content: string }> {
  const validation = validateReadPath(relativePath)
  if (!validation.valid) {
    throw new Error(validation.error)
  }

  try {
    const fullPath = await resolveSafeReadPath(relativePath, sourceId)
    const content = await fsp.readFile(fullPath, 'utf-8')

    logToFile({
      timestamp: new Date().toISOString(),
      tool: 'read_file',
      path: relativePath,
      sourceId,
      status: 'success'
    })

    return { path: relativePath, content }
  } catch (err) {
    logToFile({
      timestamp: new Date().toISOString(),
      tool: 'read_file',
      path: relativePath,
      sourceId,
      status: 'error',
      error: String(err)
    })
    throw err
  }
}

export async function createFile(relativePath: string, content: string, sourceId?: string): Promise<{ path: string; created: boolean } & ReturnType<typeof verifyWrittenFile>> {
  const validation = validateWritePath(relativePath)
  if (!validation.valid) {
    throw new Error(validation.error)
  }

  try {
    const fullPath = await resolveSafeWritePath(relativePath, sourceId)

    // Check if file exists
    if (fs.existsSync(fullPath)) {
      throw new Error('File already exists. Use append-note or choose a new path.')
    }

    // Create directory structure
    const dir = path.dirname(fullPath)
    fs.mkdirSync(dir, { recursive: true })

    // Write file
    fs.writeFileSync(fullPath, content, 'utf-8')

    logToFile({
      timestamp: new Date().toISOString(),
      tool: 'create_file',
      path: relativePath,
      status: 'success'
    })

    const verification = verifyWrittenFile({ fullPath, expectedContent: content })
    return { path: relativePath, created: true, ...verification }
  } catch (err) {
    logToFile({
      timestamp: new Date().toISOString(),
      tool: 'create_file',
      path: relativePath,
      status: 'error',
      error: String(err)
    })
    throw err
  }
}

export async function createInboxNote(relativePath: string, content: string, sourceId?: string): Promise<{ path: string; created: boolean } & ReturnType<typeof verifyWrittenFile>> {
  const validation = validateWritePath(relativePath)
  if (!validation.valid) {
    throw new Error(validation.error)
  }

  const sources = getEnabledSources({ includeIndexState: false })
  if (sources.length === 0) {
    throw new Error('No enabled knowledge sources configured')
  }

  const targetSourceId = sourceId || getInboxSourceId()
  const targetSource = sources.find(source => source.id === targetSourceId)
  if (!targetSource) {
    throw new Error(`Inbox source not found or disabled: ${targetSourceId}`)
  }

  const fullPath = await resolveSafeWritePath(relativePath, targetSource.id)

  try {
    if (fs.existsSync(fullPath)) {
      throw new Error('File already exists')
    }

    fs.mkdirSync(path.dirname(fullPath), { recursive: true })
    fs.writeFileSync(fullPath, content, 'utf-8')

    logToFile({
      timestamp: new Date().toISOString(),
      tool: 'create_inbox_note',
      path: relativePath,
      sourceId: targetSource.id,
      status: 'success'
    })

    const verification = verifyWrittenFile({ fullPath, expectedContent: content })
    return { path: relativePath, created: true, ...verification }
  } catch (err) {
    logToFile({
      timestamp: new Date().toISOString(),
      tool: 'create_inbox_note',
      path: relativePath,
      sourceId: targetSource.id,
      status: 'error',
      error: String(err)
    })
    throw err
  }
}

export async function appendFile(relativePath: string, content: string, sourceId?: string): Promise<{ path: string; appended: boolean } & ReturnType<typeof verifyWrittenFile>> {
  const validation = validateWritePath(relativePath)
  if (!validation.valid) {
    throw new Error(validation.error)
  }

  try {
    const fullPath = await resolveSafeWritePath(relativePath, sourceId)

    // Check if file exists
    if (!fs.existsSync(fullPath)) {
      throw new Error('File not found.')
    }

    // Append to file
    fs.appendFileSync(fullPath, content, 'utf-8')

    logToFile({
      timestamp: new Date().toISOString(),
      tool: 'append_file',
      path: relativePath,
      status: 'success'
    })

    const verification = verifyWrittenFile({
      fullPath,
      expectedContains: [content]
    })
    return { path: relativePath, appended: true, ...verification }
  } catch (err) {
    logToFile({
      timestamp: new Date().toISOString(),
      tool: 'append_file',
      path: relativePath,
      status: 'error',
      error: String(err)
    })
    throw err
  }
}

export async function listFolder(relativePath?: string): Promise<Array<{ path: string; type: 'file' | 'folder' }>> {
  const vaultPath = getVaultPath()
  if (relativePath && !isReadPathAllowed(relativePath)) {
    throw new Error('Access denied. The path is protected or outside the authorized project.')
  }
  const fullPath = relativePath ? await resolveSafeReadPath(relativePath) : await fsp.realpath(vaultPath)

  const entries = await fsp.readdir(fullPath, { withFileTypes: true })
  const results = []

  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue
    const entryPath = relativePath ? `${relativePath}/${entry.name}` : entry.name
    if (!isReadPathAllowed(entryPath)) continue

    results.push({
      path: entryPath,
      type: entry.isDirectory() ? ('folder' as const) : ('file' as const)
    })
  }

  return results
}
