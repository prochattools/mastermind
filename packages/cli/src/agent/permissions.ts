import { evaluateConnectedRepositoryPath } from '@mastermind/shared'

function normalizeRelativePath(relativePath: string): string | undefined {
  if (relativePath.includes('\0')) return undefined
  const normalized = relativePath.replace(/\\/g, '/')
  if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) return undefined
  const parts = normalized.split('/')
  if (parts.includes('..')) return undefined
  return parts.filter(part => part !== '' && part !== '.').join('/')
}

/**
 * The authorized project root is the builder boundary. Keep this denylist
 * limited to credential material and repository internals; indexing ignore
 * patterns are intentionally not access-control rules.
 */
export function isPathAllowed(relativePath: string): boolean {
  return isReadPathAllowed(relativePath)
}

export function isReadPathAllowed(relativePath: string): boolean {
  const normalizedPath = normalizeRelativePath(relativePath)
  if (normalizedPath === undefined || normalizedPath.length === 0) return false

  return evaluateConnectedRepositoryPath(normalizedPath, { allowSafeEnvironmentTemplates: true }) === null
}

export function isWritePathAllowed(relativePath: string): boolean {
  const normalizedPath = normalizeRelativePath(relativePath)
  if (normalizedPath === undefined || normalizedPath.length === 0) return false

  return evaluateConnectedRepositoryPath(normalizedPath) === null
}

export function validatePath(relativePath: string): { valid: boolean; error?: string } {
  return validateReadPath(relativePath)
}

export function validateReadPath(relativePath: string): { valid: boolean; error?: string } {
  if (!relativePath) {
    return { valid: false, error: 'Path cannot be empty' }
  }

  if (!isReadPathAllowed(relativePath)) {
    return { valid: false, error: 'Access denied. The path is protected or outside the authorized project.' }
  }

  return { valid: true }
}

export function validateWritePath(relativePath: string): { valid: boolean; error?: string } {
  if (!relativePath) {
    return { valid: false, error: 'Path cannot be empty' }
  }

  if (!isWritePathAllowed(relativePath)) {
    return { valid: false, error: 'Access denied. The path is protected or outside the authorized project.' }
  }

  return { valid: true }
}
