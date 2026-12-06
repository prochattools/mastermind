export type RepositoryProtectionCategory =
  | 'credential_or_key_material'
  | 'git_internals'
  | 'protected_execution_state'
  | 'signed_production_custody'
  | 'os_security_identity_store'

export type RepositoryPathProtection = {
  category: RepositoryProtectionCategory
  code: 'ABSOLUTE_PATH_BLOCKED' | 'PATH_TRAVERSAL_BLOCKED' | 'SECRET_PATH_BLOCKED' | 'PROTECTED_PATH'
  reason: string
  message: string
  hint: string
}

const PRIVATE_KEY_EXTENSIONS = new Set(['.pem', '.key', '.crt', '.der', '.p12', '.pfx', '.ppk', '.jks', '.keystore'])
const PRIVATE_SECURITY_DIRECTORIES = new Set(['.ssh', '.gnupg', '.aws', '.azure', '.kube'])
const PROTECTED_STORE_DIRECTORIES = new Set(['.private-config', 'secrets', 'secret', 'credentials', 'credential-store', 'token-store', 'password-store', 'private-key', 'private-keys', 'key-store', 'keystore'])
const PROTECTED_EXECUTION_DIRECTORIES = new Set(['.mastermind', '.buildflow', '.workbench-provider-state', '.workbench-runtime', '.workbench-state'])
const OS_SECURITY_DIRECTORIES = new Set(['.tcc'])
const SAFE_ENV_TEMPLATE_FILES = new Set([
  '.env.example',
  '.env.sample',
  '.env.template',
  '.env.local.example',
  '.env.development.example',
  '.env.production.example'
])
const SECRET_DATA_FILE_EXTENSIONS = new Set(['.json', '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.txt', '.csv', '.properties', '.env'])

function pathParts(value: string): string[] {
  return value.replace(/\\/g, '/').split('/').filter(Boolean)
}

function isApplicationStatePath(parts: string[]): boolean {
  return parts.some((part, index) => {
    const current = part.toLowerCase()
    const parent = parts[index - 1]?.toLowerCase()
    const grandparent = parts[index - 2]?.toLowerCase()
    return (parent === '.config' && ['mastermind', 'workbench'].includes(current))
      || (parent === 'application support' && grandparent === 'library' && ['mastermind', 'workbench'].includes(current))
  })
}

function protectedCategory(parts: readonly string[]): RepositoryProtectionCategory | undefined {
  const lower = parts.map(part => part.toLowerCase())
  const hasPath = (...sequence: string[]) => lower.some((part, index) =>
    sequence.every((expected, offset) => lower[index + offset] === expected)
  )
  const isOsSecurityStore = lower.some(part => PRIVATE_SECURITY_DIRECTORIES.has(part) || OS_SECURITY_DIRECTORIES.has(part))
    || hasPath('library', 'keychains')
    || hasPath('library', 'keychain')
    || hasPath('library', 'application support', 'microsoft', 'protect')
    || hasPath('appdata', 'roaming', 'microsoft', 'credentials')
    || hasPath('programdata', 'microsoft', 'crypto', 'rsa')
  if (isOsSecurityStore) {
    return 'os_security_identity_store'
  }
  if (lower.includes('.git')) {
    return 'git_internals'
  }
  if (lower.some(part => PROTECTED_STORE_DIRECTORIES.has(part))) {
    return 'credential_or_key_material'
  }
  if (parts.some(part => /^(?:mastermind[-_])?(?:release|recovery)[-_]custody(?:[-_].*)?$/i.test(part))) {
    return 'signed_production_custody'
  }
  if (lower.some(part => PROTECTED_EXECUTION_DIRECTORIES.has(part))) {
    return 'protected_execution_state'
  }
  return undefined
}

export function evaluateConnectedRepositoryRoot(rootPath: string): RepositoryPathProtection | null {
  if (!rootPath.trim()) return null
  const category = protectedCategory(pathParts(rootPath))
  if (!category) return null
  return {
    category,
    code: 'PROTECTED_PATH',
    reason: category,
    message: 'The connected root is a protected credential, Git-internal, runtime, custody, or OS security location.',
    hint: 'Connect a project root that does not expose credentials, raw Git internals, operational state, signed custody, or identity data.'
  }
}

export function normalizeRepositoryRelativePath(value: string): string {
  return value.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+/g, '/').trim()
}

export function evaluateConnectedRepositoryPath(
  requestedPath: string,
  options: { allowSafeEnvironmentTemplates?: boolean; sourceRoot?: string } = {}
): RepositoryPathProtection | null {
  const normalized = normalizeRepositoryRelativePath(requestedPath)
  const posix = requestedPath.replace(/\\/g, '/')
  const parts = pathParts(normalized)
  const basename = parts.length > 0 ? parts[parts.length - 1] : ''

  if (!requestedPath.trim() || posix.startsWith('/') || /^[a-zA-Z]:\//.test(posix)) {
    return {
      category: 'credential_or_key_material',
      code: 'ABSOLUTE_PATH_BLOCKED',
      reason: 'absolute_path',
      message: 'Absolute paths outside the connected repository are blocked.',
      hint: 'Use a repository-relative path inside the connected source.'
    }
  }
  if (parts.includes('..')) {
    return {
      category: 'credential_or_key_material',
      code: 'PATH_TRAVERSAL_BLOCKED',
      reason: 'path_traversal',
      message: 'Path traversal outside the connected repository is blocked.',
      hint: 'Use a normalized repository-relative path.'
    }
  }

  if (parts.includes('.git')) {
    return {
      category: 'git_internals',
      code: 'PROTECTED_PATH',
      reason: 'git_internal',
      message: 'Git internals are protected from repository operations.',
      hint: 'Use normal repository files; do not modify .git/**.'
    }
  }

  const category = protectedCategory([...(options.sourceRoot ? pathParts(options.sourceRoot) : []), ...parts])
  if (category) {
    return {
      category,
      code: 'PROTECTED_PATH',
      reason: category,
      message: category === 'signed_production_custody'
        ? 'Signed Production and recovery custody is protected from repository operations.'
        : category === 'protected_execution_state'
          ? 'Live Mastermind and Workbench execution state is protected from repository operations.'
          : category === 'credential_or_key_material'
            ? 'Credential stores and private security material are protected from repository operations.'
            : category === 'git_internals'
              ? 'Raw Git internals are protected; use normal Git commands for repository operations.'
              : 'Operating-system security and identity stores are protected from repository operations.',
      hint: 'Use a normal project path; credentials, raw Git internals, operational state, release custody, and OS identity stores are not project files.'
    }
  }

  const lowerBasename = basename.toLowerCase()
  const isEnvironmentFile = lowerBasename === '.env' || lowerBasename.startsWith('.env.') || lowerBasename === '.envrc'
  const isAllowedEnvironmentTemplate = options.allowSafeEnvironmentTemplates === true && SAFE_ENV_TEMPLATE_FILES.has(lowerBasename)
  const isPrivateKeyFile = PRIVATE_KEY_EXTENSIONS.has(lowerBasename.slice(lowerBasename.lastIndexOf('.')))
    || /^(id_(rsa|dsa|ecdsa|ed25519)|known_hosts)$/i.test(basename)
  const secretDataExtension = lowerBasename.slice(lowerBasename.lastIndexOf('.'))
  const secretDataStem = lowerBasename.slice(0, lowerBasename.lastIndexOf('.'))
  const isCredentialFile = /^(?:credentials?|secrets?|tokens?|passwords?|passwd|private[-_]?key|client[-_]?secret|service[-_]?account|api[-_]?keys?|access[-_]?tokens?|refresh[-_]?tokens?|auth[-_]?tokens?)$/i.test(basename)
    || (SECRET_DATA_FILE_EXTENSIONS.has(secretDataExtension)
      && /^(?:credentials?|secrets?|tokens?|passwords?|passwd|client[-_]?secret|service[-_]?account|api[-_]?keys?|access[-_]?tokens?|refresh[-_]?tokens?|auth[-_]?tokens?)(?:$|[._-])/i.test(secretDataStem))
    || ['.netrc', '.npmrc', '.pypirc'].includes(lowerBasename)
    || (normalized.toLowerCase() === '.docker/config.json')
  const isPrivateSecurityPath = parts.some(part => PRIVATE_SECURITY_DIRECTORIES.has(part.toLowerCase()))
    || parts.some(part => PROTECTED_STORE_DIRECTORIES.has(part.toLowerCase()))
    || isApplicationStatePath(parts)
    || parts.some((part, index) => index > 0 && part.toLowerCase() === 'private' && parts[index - 1].toLowerCase() === 'ai')
    || parts.some((part, index) => index > 0 && part.toLowerCase() === 'secrets' && parts[index - 1].toLowerCase() === 'ai')

  if ((isEnvironmentFile && !isAllowedEnvironmentTemplate) || isPrivateKeyFile || isCredentialFile || isPrivateSecurityPath) {
    return {
      category: 'credential_or_key_material',
      code: 'SECRET_PATH_BLOCKED',
      reason: 'protected_security_material',
      message: 'Credentials, secrets, private keys, and private security material are protected.',
      hint: 'Use a non-sensitive repository path or a redacted example file.'
    }
  }

  return null
}

const PROTECTED_CONTENT_PATTERNS = [
  /-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/i,
  /(?:github_pat_|ghp_|gho_|ghu_|ghs_|ghr_|sk_live_|rk_live_|xox[baprs]-|AKIA)[A-Za-z0-9_\-]{8,}/,
  /(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*['"][^'"]{12,}['"]/i
]

export function containsProtectedRepositoryContent(content: string): boolean {
  return PROTECTED_CONTENT_PATTERNS.some(pattern => pattern.test(content))
}
