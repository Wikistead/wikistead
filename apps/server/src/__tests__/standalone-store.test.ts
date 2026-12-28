// Most installs name no OpenFGA store in the environment. Each maintenance command finds it by itself.
import { describe, it, expect } from 'vitest'
import { fakeStore, runCommand } from './helpers/standalone-command.js'

const COMMANDS = [
  'search-sync',
  'scripts/connection-report',
  'scripts/erasure-journal-replay',
  'scripts/migrate-editor',
  'scripts/orphan-claim-sweep',
  'scripts/orphan-tuple-count',
  'scripts/page-parents-repair',
  'scripts/tenant-reset',
  'scripts/workspace-removal-sweep',
]

describe('maintenance commands with no store id in the environment', () => {
  it.each(COMMANDS)('%s stops with a clear message when there is no store, and creates none', async (command) => {
    const fake = await fakeStore([])
    try {
      const r = await runCommand(command, fake.url)
      expect(r.output).toContain('could not resolve its OpenFGA store')
      expect(r.code).not.toBe(0)
      expect(fake.asked).toEqual(['GET /stores'])
    } finally {
      fake.server.close()
    }
  }, 60_000)

  it('uses the store it finds', async () => {
    const id = '01HZZZZZZZZZZZZZZZZZZZZZZS'
    const fake = await fakeStore([{ id, name: 'wikistead' }])
    try {
      // This command reads the store before the database, which is unreachable here.
      const r = await runCommand('scripts/orphan-tuple-count', fake.url)
      expect(fake.asked, r.output).toContain(`POST /stores/${id}/read`)
    } finally {
      fake.server.close()
    }
  }, 60_000)
})
