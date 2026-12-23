// The one reader of DATABASE_ADMIN_URL. A command that needs the admin (schema-owning, RLS-bypassing)
// connection reads it here and fails closed when it is unset, empty or blank.
//
// There is no fallback to DATABASE_URL: that would run admin commands as the runtime role. Blank counts as
// unset, since docker-compose.yml passes `DATABASE_ADMIN_URL: ""` to collab.
export function requireAdminUrl(what: string, env: NodeJS.ProcessEnv = process.env): string {
  const url = env.DATABASE_ADMIN_URL
  if (typeof url !== 'string' || url.trim() === '') {
    throw new Error(
      `DATABASE_ADMIN_URL is required for ${what} and is not set. It is the privileged connection (the admin role); `
      + 'DATABASE_URL, the restricted runtime role, is never used in its place.',
    )
  }
  return url
}
