// Deliberately re-point a deployment at a different OpenFGA store, past `resolveFgaForBoot`'s
// witness-mismatch refusal. Deletes only the witness row (no store, tuple or model), so the next
// boot resolves from scratch: explicit id, else by name, else a new store.
import postgres from 'postgres'
import { readWitness, forgetWitness } from '../openfga-resolve.js'
import { bootErrorTracking } from '@wikistead/hooks'

/** Returns the witness that was forgotten, or null if there was none to forget. */
export async function forgetOpenFgaStoreBinding(sql: postgres.Sql): Promise<{ storeId: string } | null> {
  const before = await readWitness(sql)
  if (before.kind === 'no-table' || !before.witness) return null
  await forgetWitness(sql)
  return before.witness
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await bootErrorTracking('job:forget-openfga-store-binding') // before anything the run can fail on
  if (!process.argv.includes('--yes')) {
    console.error(
      'usage: pnpm openfga:forget-store-binding --yes\n\n' +
        "Deletes only this deployment's OpenFGA store-binding witness row; no store, tuple, or " +
        'model is touched. The next boot resolves a store from scratch (explicit id, else by name), ' +
        'and creates a new store if none is found by name. Use this to deliberately let a ' +
        'deployment re-point at a different store — not to make a witness-mismatch refusal go away ' +
        'without reading what it named first.',
    )
    process.exit(2)
  }
  const sql = postgres(process.env.DATABASE_URL!)
  try {
    const forgotten = await forgetOpenFgaStoreBinding(sql)
    // Report the store id from the deleted row and never from user input.
    console.log(
      forgotten
        ? `openfga:forget-store-binding: forgot the binding to store ${forgotten.storeId}`
        : 'openfga:forget-store-binding: no witness row was bound — nothing to forget',
    )
  } finally {
    await sql.end()
  }
}
