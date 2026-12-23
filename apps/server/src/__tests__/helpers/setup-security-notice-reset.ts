// Fixture work queues security notices that a later file's global outbox drain would send.
import { beforeAll } from 'vitest'
import postgres from 'postgres'
import { SECURITY_CHANGE_CLASSES } from '../../email/security-classes.js'
import { RECOVERY_MINTED_CLASS, RECOVERY_USED_CLASS } from '../../email/security-builder.js'

beforeAll(async () => {
  if (!process.env.DATABASE_ADMIN_URL) return
  const admin = postgres(process.env.DATABASE_ADMIN_URL, { max: 1, onnotice: () => {} })
  try {
    await admin`DELETE FROM email_outbox WHERE class IN ${admin([...SECURITY_CHANGE_CLASSES, RECOVERY_MINTED_CLASS, RECOVERY_USED_CLASS])}`
  } catch {
    // A database without the table (a suite that never migrated) has nothing to clear.
  } finally {
    await admin.end()
  }
})
