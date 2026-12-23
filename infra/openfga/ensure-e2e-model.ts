// FGA drift heal for the isolated e2e stack (see model-drift.ts). Runs before Playwright starts the
// servers, so they launch with matching store/model ids. Writes only .env.e2e.local.
import { ensureStackModel } from './model-drift.js'

ensureStackModel({
  label: 'ensure-e2e-model',
  stack: 'e2e',
  envFiles: ['.env.e2e.local', '.env.e2e'],
  localEnvFile: '.env.e2e.local',
  setupCmd: 'pnpm setup:e2e',
}).catch((e) => {
  console.error('ensure-e2e-model failed:', e)
  process.exit(1)
})
