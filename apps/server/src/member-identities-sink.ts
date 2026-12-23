// Registration marker for `GET /admin/members/:sub/identities`, set by whatever mounts that route
// (compare scim-sink.ts). The member row checks it so no control that would always 404 is shown. A
// registration question, not a plan question.

let registered = false

export function registerMemberIdentities(): void {
  registered = true
}

/** Test-only: reset to the default. */
export function resetMemberIdentitiesRegistration(): void {
  registered = false
}

/** Does this server serve admin visibility of member identity links at all? */
export function memberIdentitiesRegistered(): boolean {
  return registered
}
