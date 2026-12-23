// Public API members and query parameters are camelCase.
// `camelizeRow` converts database rows for replies, so a new column cannot leak its snake_case name.
// `readLegacyInput` is the only way a route may read a snake_case input. The old spelling works for one
// deprecation window and is announced with `Deprecation` (RFC 9745) and `Sunset` (RFC 8594) headers.

/** RFC 9745 `Deprecation` value: when the old spelling was deprecated (2026-12-10). */
export const DEPRECATED_AT_HEADER = '@1796860800'
/** RFC 8594 `Sunset` value: six months later. */
export const SUNSET_HEADER = 'Thu, 10 Jun 2027 00:00:00 GMT'

/** Marks the response as having used a deprecated spelling. */
export function markDeprecated(reply: { header: (k: string, v: string) => unknown }): void {
  reply.header('Deprecation', DEPRECATED_AT_HEADER)
  reply.header('Sunset', SUNSET_HEADER)
}

/** `has_another_way_in` -> `hasAnotherWayIn`. */
export function camelizeKey(key: string): string {
  return key.replace(/_([a-z0-9])/g, (_m, c: string) => c.toUpperCase())
}

type Camel<S extends string> = S extends `${infer H}_${infer T}` ? `${H}${Capitalize<Camel<T>>}` : S
export type CamelRow<T> = { [K in keyof T as K extends string ? Camel<K> : K]: T[K] }

/** Shallow key rename of a database row. Values are untouched. */
export function camelizeRow<T extends object>(row: T): CamelRow<T> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(row)) out[camelizeKey(k)] = v
  return out as CamelRow<T>
}

/**
 * Reads an input member that also accepts its legacy snake_case name. camelCase wins when both are
 * present. Using only the legacy name sets the deprecation headers on the reply.
 */
export function readLegacyInput<T = unknown>(
  source: Record<string, unknown> | null | undefined,
  camelName: string,
  legacyName: string,
  reply: { header: (k: string, v: string) => unknown },
): T | undefined {
  if (!source) return undefined
  if (source[camelName] !== undefined) return source[camelName] as T
  if (source[legacyName] !== undefined) {
    markDeprecated(reply)
    return source[legacyName] as T
  }
  return undefined
}
