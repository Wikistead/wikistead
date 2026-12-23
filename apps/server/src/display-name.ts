// Validation for space and page names: trimmed, non-empty, at most 200 characters. Shared by the UI
// routes, REST API, MCP and imports.
export const DISPLAY_NAME_MAX = 200

/** The cleaned name, or a 400 naming the broken rule. `what` is `name` or `title`. */
export function displayName(raw: unknown, what: 'name' | 'title'): string {
  const name = typeof raw === 'string' ? raw.trim() : ''
  if (!name) throw Object.assign(new Error(`empty ${what}`), { statusCode: 400 })
  if ([...name].length > DISPLAY_NAME_MAX) {
    throw Object.assign(new Error(`${what} is longer than ${DISPLAY_NAME_MAX} characters`), { statusCode: 400, code: `${what}_too_long` })
  }
  return name
}
