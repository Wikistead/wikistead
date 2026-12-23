// Extension point for AI features. With no factory registered, AI is off. The host gathers
// context through normal authorization checks first, and the provider only completes over what it
// is given.

// A fragment of assistant text to append (not the cumulative text).
export interface AIStreamDelta { readonly type: 'delta'; readonly text: string }
// Terminal event. Usage fields follow the same rules as complete().
export interface AIStreamDone {
  readonly type: 'done'
  readonly tokens?: number
  readonly inputTokens?: number
  readonly outputTokens?: number
}
export type AIStreamEvent = AIStreamDelta | AIStreamDone

// Provider-independent tool-calling shapes. `inputSchema` is the same JSON Schema that MCP's
// tools/list returns. providers.ts maps it to each provider's format.
export interface AIToolDef {
  readonly name: string
  readonly description: string
  readonly inputSchema: Record<string, unknown>
}
export interface AIToolCallEvent { readonly type: 'tool_call'; readonly id: string; readonly name: string; readonly args: Record<string, unknown> }
export interface AIToolResultEvent { readonly type: 'tool_result'; readonly id: string; readonly name: string; readonly result: unknown; readonly isError: boolean }
export interface AIToolLoopDone {
  readonly type: 'done'
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly turns: number
  // 'authz_denied' ends the loop immediately so the model cannot retry around a refusal.
  readonly stoppedReason: 'end_turn' | 'max_turns' | 'deadline' | 'authz_denied'
}
export type AIToolLoopEvent = AIStreamDelta | AIToolCallEvent | AIToolResultEvent | AIToolLoopDone

export interface AIToolExecution { readonly result: unknown; readonly isError: boolean; readonly abortLoop?: boolean }

// A previous turn of the same conversation, replayed for follow-ups. Text only: the assistant's
// final answer, never intermediate tool calls or results.
export interface AIConversationTurn {
  readonly role: 'user' | 'assistant'
  readonly text: string
}

export interface AIToolLoopInput {
  readonly prompt: string
  readonly context?: string
  readonly history?: readonly AIConversationTurn[]
  readonly tools: readonly AIToolDef[]
  // Runs one tool call. `abortLoop` (on an authorization refusal) ends the whole invocation. Other
  // failures return `isError: true` and go back to the model as a normal tool result.
  readonly executeTool: (name: string, args: Record<string, unknown>) => Promise<AIToolExecution>
  readonly maxTurns: number
  readonly deadlineMs: number
}

export interface AIProvider {
  readonly name: string
  // Completes a prompt over already-authorized context.
  complete(input: { prompt: string; context?: string }): Promise<{
    text: string
    // @deprecated Combined estimate. Not authoritative for billing, but preferred over
    // estimateTokens() when present.
    tokens?: number
    // Authoritative only when both are present (metered as ai.tokens.input / ai.tokens.output).
    // Otherwise `tokens` or the estimate is used.
    inputTokens?: number
    outputTokens?: number
  }>
  // Optional so test doubles can implement only `complete`. Every factory in providers.ts
  // implements it. Callers treat a missing method as a configuration error.
  stream?(input: { prompt: string; context?: string }): AsyncIterable<AIStreamEvent>
  // Tool-calling loop bounded by maxTurns and one overall deadline. Optional like `stream`.
  // The selection transform uses `stream` because it must never have tools.
  runWithTools?(input: AIToolLoopInput): AsyncIterable<AIToolLoopEvent>
}

// A tenant's BYOK config, already decrypted by the caller.
export interface AIProviderConfig {
  readonly provider: 'anthropic' | 'openai' | 'gemini' | 'openai-compatible'
  readonly apiKey: string
  readonly model?: string
  // Only for 'openai-compatible': an admin-supplied endpoint, allowed by an operator flag and
  // fetched through the SSRF guard (apps/server/src/safe-fetch.ts). Other providers use fixed hosts.
  readonly baseUrl?: string
}

let _factory: ((config: AIProviderConfig) => AIProvider) | null = null

// This registers a factory because each tenant has its own credentials.
export function registerAIProviderFactory(factory: (config: AIProviderConfig) => AIProvider): void {
  _factory = factory
}

// Null when AI is off. Per-tenant config is resolved in apps/server/src/ai/provider-resolver.ts.
export function getAIProviderFactory(): ((config: AIProviderConfig) => AIProvider) | null {
  return _factory
}

// Test-only: restore the default (no factory).
export function resetAIProviderFactory(): void {
  _factory = null
}
