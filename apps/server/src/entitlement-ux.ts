// Two kinds of access loss, with opposite disclosure rules:
//   authz loss (revoked, restricted, not yours) → notFound(): a 404, so the resource's existence is
//     not revealed. Never offer an upgrade.
//   entitlement loss (a plan feature is off) → entitlementDenied(): a 403 with `upgrade: true`.
//     Stored data is kept and upgrading again restores it.

export interface AppError extends Error {
  statusCode: number
  code?: string
  upgrade?: boolean
}

// Authz loss or not found. Says nothing about access or upgrades.
export function notFound(message = 'not found'): AppError {
  return Object.assign(new Error(message), { statusCode: 404 }) as AppError
}

// Entitlement denial: 403 with a stable `<feature>_not_entitled` code and `upgrade: true`. Not a 404,
// which would imply the data is gone.
export function entitlementDenied(feature: string, message?: string): AppError {
  return Object.assign(new Error(message ?? `${feature} is not available on this plan`), {
    statusCode: 403,
    code: `${feature}_not_entitled`,
    upgrade: true,
  }) as AppError
}
