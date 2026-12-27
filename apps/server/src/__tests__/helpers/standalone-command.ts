// Runs one maintenance command as its own process against a stand-in for OpenFGA.
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { resolve } from 'node:path'

const SERVER = resolve(import.meta.dirname, '..', '..', '..')

// A stand-in for OpenFGA that records what each command asked it.
export async function fakeStore(stores: { id: string; name: string }[]): Promise<{ url: string; asked: string[]; server: Server }> {
  const asked: string[] = []
  const server = createServer((req, res) => {
    const path = req.url!.split('?')[0]!
    asked.push(`${req.method} ${path}`)
    res.setHeader('content-type', 'application/json')
    if (path === '/stores') res.end(JSON.stringify({ stores, continuation_token: '' }))
    else if (path.endsWith('/authorization-models')) res.end(JSON.stringify({ authorization_models: [{ id: '01HZZZZZZZZZZZZZZZZZZZZZZM' }] }))
    else res.end(JSON.stringify({ tuples: [], continuation_token: '' }))
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, asked, server }
}

// Every other service points at a closed port, so no run can touch a real one.
export function runCommand(command: string, openfga: string): Promise<{ code: number | null; output: string }> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    OPENFGA_API_URL: openfga,
    DATABASE_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
    DATABASE_ADMIN_URL: 'postgres://nobody:nothing@127.0.0.1:1/none',
    VALKEY_URL: 'redis://127.0.0.1:1',
  }
  for (const k of ['OPENFGA_STORE_ID', 'OPENFGA_MODEL_ID', 'SENTRY_DSN']) delete env[k]
  return new Promise((done) => {
    const child = spawn(process.execPath, ['--import', 'tsx', resolve(SERVER, 'src', `${command}.ts`)], { cwd: SERVER, env })
    let output = ''
    child.stdout.on('data', (d) => (output += d))
    child.stderr.on('data', (d) => (output += d))
    const timer = setTimeout(() => child.kill('SIGKILL'), 45_000)
    child.on('close', (code) => { clearTimeout(timer); done({ code, output }) })
  })
}
