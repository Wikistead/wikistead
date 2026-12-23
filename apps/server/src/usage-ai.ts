import { recordUsage } from './usage.js'
import type { TenantDb } from './db/index.js'

// AI metered resource ids and the input/output split write. usage.ts stays resource-agnostic.
export const AI_TOKENS = 'ai.tokens'
export const AI_TOKENS_INPUT = 'ai.tokens.input'
export const AI_TOKENS_OUTPUT = 'ai.tokens.output'

// The only writer of the split resources. Estimated counts must never be used to debit prepaid credit,
// only provider-reported ones. Not transactional: nothing reads these yet, and a partial write is visible
// as `ai:${id}:in` without its `:out` row.
export async function recordAiSplitUsage(
  db: TenantDb,
  period: string,
  id: string,
  usage: { inputTokens: number; outputTokens: number },
): Promise<void> {
  await recordUsage(db, AI_TOKENS_INPUT, period, `ai:${id}:in`, usage.inputTokens)
  await recordUsage(db, AI_TOKENS_OUTPUT, period, `ai:${id}:out`, usage.outputTokens)
}
