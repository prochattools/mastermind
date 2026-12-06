export type HostStartupMode = 'maintenance' | 'normal' | 'packet-hold'

export const HOST_STARTUP_POLICY_CONTRACT_MARKER = 'mastermind-host-startup-policy-v1'

/**
 * The portable host defaults to maintenance unless the controller supplied an
 * explicit normal policy. Standalone CLI servers keep their historical normal
 * behavior unless a lifecycle controller explicitly sets maintenance.
 */
export function resolveHostStartupMode(environment: Record<string, string | undefined>): HostStartupMode {
  if (environment.MASTERMIND_HOST_STARTUP_POLICY !== undefined &&
      environment.MASTERMIND_HOST_STARTUP_POLICY !== 'maintenance' &&
      environment.MASTERMIND_HOST_STARTUP_POLICY !== 'normal' &&
      environment.MASTERMIND_HOST_STARTUP_POLICY !== 'packet-hold') return 'maintenance'
  if (environment.MASTERMIND_HOST_STARTUP_POLICY === 'normal') return 'normal'
  if (environment.MASTERMIND_HOST_STARTUP_POLICY === 'packet-hold') return 'packet-hold'
  if (environment.MASTERMIND_HOST_STARTUP_POLICY === 'maintenance') return 'maintenance'
  return environment.MASTERMIND_PORTABLE_HOST === '1' ? 'maintenance' : 'normal'
}

export function allowsAutomaticStartupWork(environment: Record<string, string | undefined>): boolean {
  return resolveHostStartupMode(environment) === 'normal'
}
