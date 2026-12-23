// The hostname a custom domain's CNAME must point at for its certificate to be issued. Until a
// source is registered this returns null and the admin screen shows nothing.
type TargetSource = () => string | null

let source: TargetSource | null = null

/** Called at boot. */
export function registerCustomDomainTarget(fn: TargetSource): void {
  source = fn
}

/** Test-only: reset to the default. */
export function resetCustomDomainTarget(): void {
  source = null
}

/** The hostname a verified custom domain's DNS should point at, or null when there is none to name. */
export function customDomainTarget(): string | null {
  let v: string | null | undefined
  try { v = source?.() } catch { return null } // a broken source names no target and must not take the list route down
  const host = typeof v === 'string' ? v.trim().toLowerCase() : ''
  // Hostname only, since users paste this into a DNS panel.
  return /^(?=.{1,253}$)([a-z0-9](-?[a-z0-9])*\.)+[a-z]{2,}$/.test(host) ? host : null
}
