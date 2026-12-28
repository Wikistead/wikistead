import type { FastifyInstance, FastifyRequest } from 'fastify'
import { isSearchUnavailable, type AIToolDef, type AIToolExecution } from '@wikistead/hooks'
import { ASSISTANT_TOOLS, AssistantToolError } from './assistant-tools.js'
import { CONFIRM_REQUIRED_TOOLS, waitForConfirmation } from './confirmation-gate.js'
import { readIntEnv } from '../env-number.js'

// Adapts ASSISTANT_TOOLS to a provider's `runWithTools` loop: a tool-declaration list and an
// `executeTool` callback that maps `AssistantToolError.kind` onto `abortLoop`. Provider-agnostic.

export function assistantToolDefs(): AIToolDef[] {
  return ASSISTANT_TOOLS.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }))
}

export function makeExecuteTool(req: FastifyRequest, app: FastifyInstance): (name: string, args: Record<string, unknown>) => Promise<AIToolExecution> {
  return async (name, args) => {
    const tool = ASSISTANT_TOOLS.find((t) => t.name === name)
    // An unknown tool name is a recoverable model error, and the model can retry.
    if (!tool) return { result: `unknown tool: ${name}`, isError: true }
    try {
      const result = await tool.run(req, app, args)
      return { result, isError: false }
    } catch (e) {
      if (e instanceof AssistantToolError) return { result: e.message, isError: true, abortLoop: e.kind === 'authz_denied' }
      if (isSearchUnavailable(e)) {
        app.searchHealth.workFailed(e)
        return { result: 'search is unavailable right now, so it is not known whether matching pages exist', isError: true }
      }
      // Unexpected failure: do not forward the raw error to the model, which could expose internals.
      req.log.error({ err: e, tool: name }, 'assistant tool loop: tool execution failed')
      return { result: 'internal error', isError: true }
    }
  }
}

// create_comment and publish_page wait for explicit user confirmation. Other write tools run
// immediately and offer undo. Exported so the assistant route's deadline can allow for the wait.
export const DEFAULT_CONFIRM_TIMEOUT_MS = 5 * 60_000

// Holds the id of the tool call the route last forwarded as a `tool_call` SSE event, since
// `executeTool`'s signature carries no id. Safe because the provider loop yields each `tool_call`
// before executing it and finishes executing it before yielding the next.
export interface ToolCallIdCell { current: string | undefined }

export function makeConfirmGatedExecuteTool(
  req: FastifyRequest,
  app: FastifyInstance,
  invocationId: string,
  pendingToolCallId: ToolCallIdCell,
  confirmTimeoutMs = DEFAULT_CONFIRM_TIMEOUT_MS,
): (name: string, args: Record<string, unknown>) => Promise<AIToolExecution> {
  const base = makeExecuteTool(req, app)
  return async (name, args) => {
    if (CONFIRM_REQUIRED_TOOLS.has(name)) {
      const toolCallId = pendingToolCallId.current
      // An unset id cannot match any confirmation, so treat it as a decline instead of waiting.
      const proceed = toolCallId != null && await waitForConfirmation(app.valkey, invocationId, req.tenant.id, req.user!.sub, toolCallId, confirmTimeoutMs)
      // A decline or timeout is a recoverable tool result and does not abort the loop.
      if (!proceed) return { result: 'the user did not confirm this action', isError: true }
    }
    return base(name, args)
  }
}

// Loop budgets passed by the assistant route. Multi-step write tasks commonly take 14-17 turns because
// models re-explore the workspace and retry validation errors, so maxTurns = 25 leaves headroom. The
// deadline is what stops a runaway. deadlineMs is an estimate, checked only between turns, so a run can
// overrun it by one turn's fetch timeout plus tool time. Both can be overridden via env.
export const DEFAULT_MAX_TURNS = readIntEnv('AI_TOOL_LOOP_MAX_TURNS', process.env.AI_TOOL_LOOP_MAX_TURNS, 25)
export const DEFAULT_DEADLINE_MS = readIntEnv('AI_TOOL_LOOP_DEADLINE_MS', process.env.AI_TOOL_LOOP_DEADLINE_MS, 60_000, { min: 1000 })
