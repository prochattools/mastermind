import fs from 'node:fs'
import path from 'node:path'
import { getConfigDir } from '../utils/paths'

export const SOURCE_RELOCATION_ADMISSION_FILE = '.source-relocation-admission.json'

/** Fail closed while the lifecycle controller owns a source-relocation fence. */
export function assertSourceRelocationAdmissionOpen(configRoot = getConfigDir()): void {
  const marker = path.join(configRoot, SOURCE_RELOCATION_ADMISSION_FILE)
  let stat: fs.Stats
  try {
    stat = fs.lstatSync(marker)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw error
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0) {
    throw new Error('unsafe source-relocation admission marker')
  }

  // Recheck the opened inode without following a replacement symlink. Any
  // concurrent replacement or unreadable marker fails closed.
  let descriptor: number
  try {
    descriptor = fs.openSync(marker, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0))
  } catch {
    throw new Error('source-relocation admission marker changed or cannot be opened safely')
  }
  try {
    const opened = fs.fstatSync(descriptor)
    if (!opened.isFile() || opened.dev !== stat.dev || opened.ino !== stat.ino || opened.nlink !== 1 || (opened.mode & 0o077) !== 0) {
      throw new Error('unsafe source-relocation admission marker')
    }
  } finally {
    fs.closeSync(descriptor)
  }
  throw new Error('source relocation is in progress; configuration writes are fenced')
}
