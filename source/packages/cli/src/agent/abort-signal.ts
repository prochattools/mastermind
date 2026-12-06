/** Throw a stable AbortError when a request-owned operation has been cancelled. */
export function throwIfAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const error = new Error('Operation was cancelled.') as Error & { code?: string; cause?: unknown }
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  if (signal.reason !== undefined) error.cause = signal.reason
  throw error
}
