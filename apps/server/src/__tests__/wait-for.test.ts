import { describe, it, expect, afterEach } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { CONDITIONS, waitFor } from '../scripts/wait-for.js'

const ADMIN = process.env.DATABASE_ADMIN_URL!
const RUNTIME = process.env.DATABASE_URL!
const CLOSED = 'postgres://app:app@127.0.0.1:1/app'
const fast = { timeoutMs: 200, intervalMs: 20, log: () => {} }

describe('waitFor', () => {
  it('retries until the condition holds, checks them in order and logs a reason once', async () => {
    const lines: string[] = []
    const order: string[] = []
    let left = 3
    await waitFor(['a', 'b'], {
      ...fast, timeoutMs: 5000, log: (l) => lines.push(l),
      conditions: {
        a: async () => { order.push('a'); if (left-- > 0) throw new Error('starting') },
        b: async () => { order.push('b') },
      },
    })
    expect(order).toEqual(['a', 'a', 'a', 'a', 'b'])
    expect(lines).toEqual(['wait-for: "a" is not ready yet: starting', 'wait-for: "a" is ready', 'wait-for: "b" is ready'])
  })

  it('gives up after the timeout and names the condition and the last error', async () => {
    await expect(waitFor(['database'], { ...fast, env: { DATABASE_URL: CLOSED } }))
      .rejects.toThrow(/gave up on "database" after 0 seconds: .*ECONNREFUSED/)
  })

  it('refuses an unknown or missing condition', async () => {
    await expect(waitFor(['databse'], fast)).rejects.toThrow(/unknown condition databse/)
    await expect(waitFor([], fast)).rejects.toThrow(/no condition given/)
  })
})

describe('database', () => {
  it('holds when Postgres answers, also for a refused password or a missing database', async () => {
    await CONDITIONS.database!({ DATABASE_URL: RUNTIME })
    const badPassword = new URL(RUNTIME); badPassword.password = 'wrong'
    await CONDITIONS.database!({ DATABASE_URL: badPassword.toString() })
    const noDatabase = new URL(RUNTIME); noDatabase.pathname = '/does_not_exist'
    await CONDITIONS.database!({ DATABASE_URL: noDatabase.toString() })
  })

  it('reads the OpenFGA datastore URI when that is the only one', async () => {
    await CONDITIONS.database!({ OPENFGA_DATASTORE_URI: ADMIN })
    await expect(CONDITIONS.database!({ OPENFGA_DATASTORE_URI: CLOSED })).rejects.toThrow()
    await expect(CONDITIONS.database!({})).rejects.toThrow(/OPENFGA_DATASTORE_URI is not set/)
  })
})

describe('migrations', () => {
  it('holds on a migrated database and not on one the migrate job has not reached', async () => {
    await CONDITIONS.migrations!({ DATABASE_URL: RUNTIME })
    const empty = new URL(ADMIN); empty.pathname = '/postgres'
    await expect(CONDITIONS.migrations!({ DATABASE_URL: empty.toString() })).rejects.toThrow(/migrate job has not run yet/)
  })
})

describe('openfga', () => {
  let server: Server | undefined
  afterEach(() => { server?.close(); server = undefined })
  async function answering(status: number): Promise<string> {
    server = createServer((_req, res) => { res.statusCode = status; res.end() })
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', () => r()))
    return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  }

  it('needs a healthy OpenFGA', async () => {
    await CONDITIONS.openfga!({ OPENFGA_API_URL: `${await answering(200)}/` })
    server!.close()
    await expect(CONDITIONS.openfga!({ OPENFGA_API_URL: await answering(503) })).rejects.toThrow(/answered 503/)
  })
})
