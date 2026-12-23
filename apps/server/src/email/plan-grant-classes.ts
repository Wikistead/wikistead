// The two mails of a plan grant with an end date, sent to every administrator. Kept separate from the builder
// to avoid an import cycle with outbox.ts.
/** Seven days before the grant ends (at once when the grant is shorter): the date, and how to keep the plan. */
export const PLAN_GRANT_ENDING_CLASS = 'plan_grant_ending'
/** The grant ended: the features stay for the downgrade grace, then the workspace is on the plan it pays for. */
export const PLAN_GRANT_ENDED_CLASS = 'plan_grant_ended'

/**
 * The outbox row's fold key, which also identifies the grant for the builder. One key per grant, kind and recipient,
 * so two administrators' mails are never merged.
 */
export function planGrantMailFoldKey(grantId: string, memberSub: string, kind: 'ending' | 'ended'): string {
  return `plan_grant:${grantId}:${kind}:${memberSub}`
}

export function grantIdFromFoldKey(foldKey: string | null): string | null {
  const m = /^plan_grant:([0-9a-f-]{36}):(ending|ended):/.exec(foldKey ?? '')
  return m ? m[1]! : null
}
