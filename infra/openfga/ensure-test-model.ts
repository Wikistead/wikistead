// FGA drift heal for the isolated server-test stack (see model-drift.ts). Runs before the server
// tests and writes only the local env override.
import { ensureStackModel } from './model-drift.js'

ensureStackModel({
  label: 'ensure-test-model',
  stack: 'server-test',
  envFiles: ['.env.server-test.local', '.env.server-test'],
  localEnvFile: '.env.server-test.local',
  setupCmd: 'pnpm setup:server-test',
}).catch((e) => {
  console.error('ensure-test-model failed:', e)
  process.exit(1)
})
