// Site gate: may this site do work outside its own database right now? The loops that purge shared
// objects, send mail or webhooks, run imports, check custom domains or reconcile plans ask here before
// each unit of work.
//
// By default everything is allowed (no gate is registered). A module that registers a gate also
// asserts it at boot, since the default allows. Authorization repair, search and trash
// retention are not gated: they only touch the site's own stores.
export interface SiteGate {
  /** May `work` (a stable label for the loop or CLI) run right now? A rejection is treated as "no". */
  mayRun(work: string): boolean | Promise<boolean>
}

let registered: SiteGate | null = null

export function registerSiteGate(gate: SiteGate): void {
  registered = gate
}

export function siteGateRegistered(): boolean {
  return registered !== null
}

/** Test hook: forget the registered gate. */
export function resetSiteGateForTests(): void {
  registered = null
}

/** No gate registered: allowed. A gate that throws: not allowed. */
export async function mayDoExternalWork(work: string): Promise<boolean> {
  if (!registered) return true
  try {
    return await registered.mayRun(work)
  } catch {
    return false
  }
}

/** For an entry point that registers a gate: refuse to start without one (the default would fail open). */
export function assertSiteGateRegistered(where: string): void {
  if (!registered) {
    throw new Error(`${where}: no site gate is registered — the default is "always allowed", so a site without one would run its outside-facing loops after a failover`)
  }
}

/**
 * For a CLI entry point: exit 0 without doing anything when this site may not do outside work. A standby
 * is not a failure, and a non-zero exit would make the scheduler retry. No-op without a gate.
 */
export async function exitUnlessPrimary(cli: string): Promise<void> {
  if (await mayDoExternalWork(`cli:${cli}`)) return
  console.log(`site gate: this site is not the primary — ${cli} did nothing`)
  process.exit(0)
}
