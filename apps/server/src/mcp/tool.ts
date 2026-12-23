import type { FastifyInstance, FastifyRequest } from 'fastify'
import type { McpPrincipal } from '../auth/mcp-request-auth.js'

// The frame every MCP tool is written in. A tool is a thin broker over an existing service function
// called as `user:<sub>`: the service re-checks OpenFGA, and the tool only turns its answer into text.

type Property =
  | { type: 'string'; enum?: readonly string[]; description?: string }
  | { type: 'integer'; minimum?: number; description?: string }
  | { type: 'boolean'; description?: string }
  | { type: 'array'; items: { type: 'string' }; maxItems?: number; description?: string }
  | { type: readonly ['string', 'null']; description?: string }

export interface McpInputSchema {
  type: 'object'
  properties: Record<string, Property>
  required?: string[]
  additionalProperties: false
}

export interface McpTool {
  name: string
  /** The human-readable name a client may show instead of `name`. */
  title: string
  description: string
  scope: 'read' | 'write'
  /** Readers may see the result at once, or text may be lost: the client should ask the person first. */
  destructive?: true
  inputSchema: McpInputSchema
  run: (req: FastifyRequest, app: FastifyInstance, principal: McpPrincipal, args: Record<string, unknown>) => Promise<string>
}

/** A tool-level error, carried back as a tool result with isError:true (not a JSON-RPC protocol error). */
export class ToolError extends Error {}
export const toolError = (m: string): ToolError => new ToolError(m)

export const statusOf = (e: unknown): number | undefined => (e as { statusCode?: number }).statusCode
export const codeOf = (e: unknown): string | undefined => (e as { code?: string }).code

/**
 * Map a service error to a tool error. Not-found and forbidden become the same `denied` text. A 400
 * or 422 passes its message on. Anything else is returned as is and reported as an internal error.
 */
export function refusal(e: unknown, denied: string): unknown {
  const status = statusOf(e)
  if (status === 403 || status === 404) return toolError(denied)
  if (codeOf(e) === 'storage_quota') return toolError('storage quota exceeded')
  if (status === 400 || status === 422) return toolError((e as Error).message)
  return e
}

// In MCP revision 2025-11-25 an absent hint means "destructive, open world", so every hint is set.
// Hints only help a client decide whether to ask the user. Nothing relies on them for safety.
function annotationsOf(tool: McpTool): Record<string, boolean> {
  return tool.scope === 'read'
    ? { readOnlyHint: true, openWorldHint: false }
    : { readOnlyHint: false, destructiveHint: tool.destructive === true, openWorldHint: false }
}

export const describeTool = (t: McpTool) => ({
  name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: annotationsOf(t),
})

// Ids are opaque and not always UUIDs. This allows any of our ids while rejecting characters that
// have meaning in an OpenFGA object or relation.
const ID = /^[A-Za-z0-9_-]{1,64}$/
export const isId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)

/**
 * Check a call's arguments against the tool's own schema, before the tool looks anything up. Throws a ToolError that
 * names the argument. A blank string does not satisfy a required argument.
 */
export function checkArguments(tool: McpTool, raw: unknown): Record<string, unknown> {
  const args = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const { properties, required = [] } = tool.inputSchema
  const unknown = Object.keys(args).find((k) => !Object.hasOwn(properties, k))
  if (unknown !== undefined) throw toolError(`unknown argument: ${unknown.slice(0, 64)}`)
  for (const key of [...required, ...Object.keys(properties).filter((k) => !required.includes(k))]) {
    checkOne(key, properties[key]!, args[key], required.includes(key))
  }
  return args
}

function checkOne(key: string, p: Property, value: unknown, required: boolean): void {
  if ('enum' in p && p.enum) {
    if (value === undefined && !required) return
    if (!p.enum.includes(value as string)) throw toolError(`${key} must be ${orList(p.enum)}`)
    return
  }
  if (value === undefined || (typeof value === 'string' && !value.trim())) {
    if (required) throw toolError(`${key} is required`)
    if (value === undefined) return
  }
  if (Array.isArray(p.type)) {
    if (value === null) return
    checkString(key, value)
  } else if (p.type === 'string') checkString(key, value)
  else if (p.type === 'boolean') {
    if (typeof value !== 'boolean') throw toolError(`${key} must be true or false`)
  } else if (p.type === 'integer') {
    const min = (p as { minimum?: number }).minimum ?? 0
    if (!Number.isInteger(value) || (value as number) < min) throw toolError(`${key} must be a whole number from ${min}`)
  } else {
    const max = (p as { maxItems?: number }).maxItems ?? Infinity
    if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) throw toolError(`${key} must be a list of strings`)
    if (value.length > max) throw toolError(`${key} may have at most ${max} entries`)
  }
}

function checkString(key: string, value: unknown): void {
  if (typeof value !== 'string') throw toolError(`${key} must be a string`)
  if (key.endsWith('Id') && !isId(value)) throw toolError(`${key} is not a valid id`)
}

const orList = (values: readonly string[]): string => {
  const quoted = values.map((v) => `'${v}'`)
  return quoted.length === 1 ? quoted[0]! : `${quoted.slice(0, -1).join(', ')} or ${quoted.at(-1)}`
}
