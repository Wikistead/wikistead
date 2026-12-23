// Prints how many tuples this stack's OpenFGA database holds. The count covers the whole database,
// including retired stores not yet reclaimed, so it can exceed the live store's size. Read from
// OpenFGA's own tables (there is no API for it). On failure nothing is printed and the caller leaves
// the store alone. A tsx entry point because `postgres` does not resolve from bare node at the root.
import postgres from 'postgres'

function openfgaDbUrl(adminUrl: string): string {
  const u = new URL(adminUrl)
  u.pathname = '/openfga'
  return u.toString()
}

async function main(): Promise<void> {
  const adminUrl = process.env.DATABASE_ADMIN_URL
  if (!adminUrl) {
    console.error('[store-size] DATABASE_ADMIN_URL is not set')
    process.exit(2)
  }
  const sql = postgres(openfgaDbUrl(adminUrl), { max: 1, onnotice: () => {} })
  try {
    const [row] = await sql<{ n: number }[]>`SELECT count(*)::int AS n FROM tuple`
    // stdout is the answer, so a caller can `capture()` it. Everything else goes to stderr.
    console.log(`TUPLES=${row?.n ?? 0}`)
  } finally {
    await sql.end()
  }
}

void main()
