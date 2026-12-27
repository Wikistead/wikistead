// One printable line saying why an operation failed, for command output an operator may paste into a
// report. Messages from the permission store and the search engine can quote what they were asked
// about, so user ids are masked on top of the shared redaction.
import { redactText } from '@wikistead/hooks'

const PRINCIPAL = /\b(user|group|api_key):[^\s'"#,()[\]{}]+/g
const MAX_LENGTH = 300
const MAX_DEPTH = 3

export function describeFailure(err: unknown): string {
  const parts: string[] = []
  let current: unknown = err
  for (let depth = 0; depth < MAX_DEPTH && current !== undefined && current !== null; depth++) {
    const e = current as { name?: unknown; message?: unknown; code?: unknown; cause?: unknown }
    const name = typeof e.name === 'string' && e.name !== 'Error' ? e.name : ''
    const code = typeof e.code === 'string' ? e.code : ''
    const message = typeof e.message === 'string' ? e.message : typeof current === 'string' ? current : ''
    const text = [name, code, message].filter(Boolean).join(' ')
    if (text) parts.push(text)
    current = e.cause
  }
  const line = redactText(parts.join(' <- ') || 'unknown error')
    .replace(PRINCIPAL, '$1:[redacted]')
    .replace(/\s+/g, ' ')
  return line.length > MAX_LENGTH ? `${line.slice(0, MAX_LENGTH)}...` : line
}
