import path from 'path'
import os from 'os'
import fs from 'fs'

export function expandTilde(filePath: string): string {
  if (filePath.startsWith('~')) {
    return path.join(os.homedir(), filePath.slice(1))
  }
  return filePath
}

export function getConfigDir(): string {
  const override = String(process.env.MASTERMIND_CONFIG_DIR || process.env.WORKBENCH_CONFIG_DIR || '').trim()
  return override ? path.resolve(expandTilde(override)) : expandTilde('~/.mastermind')
}

/**
 * Resolve the owner Action credential independently from the application data
 * root. MASTERMIND_CONFIG_DIR/WORKBENCH_CONFIG_DIR select state storage; they
 * do not relocate the owner credential. The canonical file wins when present,
 * with the documented legacy location retained as a compatibility fallback.
 */
export function getActionTokenFilePath(homeDir = os.homedir()): string {
  const canonical = path.join(homeDir, '.config', 'mastermind', 'runtime.env')
  const legacy = path.join(homeDir, '.config', 'workbench', 'runtime.env')
  return fs.existsSync(canonical) || !fs.existsSync(legacy) ? canonical : legacy
}

export function getConfigPath(): string {
  return path.join(getConfigDir(), 'config.json')
}

export function getAuditLogPath(): string {
  return path.join(getConfigDir(), 'audit.log')
}

export function getIndexPath(): string {
  return path.join(getConfigDir(), 'index.json')
}

export function getIndexDir(): string {
  return path.join(getConfigDir(), 'indexes')
}

export function getSourceIndexPath(sourceId: string): string {
  const safeSourceId = sourceId.replace(/[^a-zA-Z0-9._-]/g, '_')
  return path.join(getIndexDir(), `${safeSourceId}.json`)
}
