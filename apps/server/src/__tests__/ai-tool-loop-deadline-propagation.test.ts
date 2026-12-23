// AI_TOOL_LOOP_DEADLINE_MS sets tool-loop.ts's DEFAULT_DEADLINE_MS and, through it, ai-assistant.ts's
// ASSISTANT_DEADLINE_MS. Both are read at module load, hence vi.resetModules() and re-import.
import { describe, it, expect, vi, afterEach } from 'vitest'

async function importWithDeadlineEnv(value: string | undefined) {
  vi.resetModules()
  const saved = process.env.AI_TOOL_LOOP_DEADLINE_MS
  if (value === undefined) delete process.env.AI_TOOL_LOOP_DEADLINE_MS
  else process.env.AI_TOOL_LOOP_DEADLINE_MS = value
  try {
    const toolLoop = await import('../ai/tool-loop.js')
    const aiAssistant = await import('../routes/ai-assistant.js')
    return { toolLoop, aiAssistant }
  } finally {
    if (saved === undefined) delete process.env.AI_TOOL_LOOP_DEADLINE_MS
    else process.env.AI_TOOL_LOOP_DEADLINE_MS = saved
  }
}

afterEach(() => { vi.resetModules() })

describe('AI_TOOL_LOOP_DEADLINE_MS reaches both consumers', () => {
  it('by default DEFAULT_DEADLINE_MS is 60s and ASSISTANT_DEADLINE_MS is confirm-timeout + that', async () => {
    const { toolLoop, aiAssistant } = await importWithDeadlineEnv(undefined)
    expect(toolLoop.DEFAULT_DEADLINE_MS).toBe(60_000)
    expect(aiAssistant.ASSISTANT_DEADLINE_MS).toBe(toolLoop.DEFAULT_CONFIRM_TIMEOUT_MS + 60_000)
  })

  it('an override changes both constants', async () => {
    const { toolLoop, aiAssistant } = await importWithDeadlineEnv('120000')
    expect(toolLoop.DEFAULT_DEADLINE_MS).toBe(120_000)
    expect(aiAssistant.ASSISTANT_DEADLINE_MS).toBe(toolLoop.DEFAULT_CONFIRM_TIMEOUT_MS + 120_000)
  })
})
