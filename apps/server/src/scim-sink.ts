// Whether this server serves directory provisioning. Whatever mounts the `/scim/v2` routes calls
// registerScim() at startup. Otherwise the answer stays false and the admin console hides the SCIM
// tab. Same pattern as audit/sink.ts and analytics/sink.ts.

let registered = false

export function registerScim(): void {
  registered = true
}

/** Test helper: reset to unregistered. Module state is per test file. */
export function resetScimRegistration(): void {
  registered = false
}

/** Does this server serve SCIM at all? */
export function scimRegistered(): boolean {
  return registered
}
