// The erasure journal. A point-in-time restore from backups (kept 14 days) brings erased people
// back, so each erasure first writes an entry outside the database that `pnpm erasure:replay` applies
// after a restore. Entries hold no subject, email or name, and a member
// is identified only by a hash of the row id. `ERASURE_JOURNAL_BUCKET` / `_PREFIX` move them out of the
// default `erasure-journal/` in the data bucket, and reads still cover the old place. Retention is 15 days.
import { createHash } from 'node:crypto'
import { LogicalStorageDriver, type StorageDriver } from '../storage/index.js'

/** The legacy (and default) prefix. */
export const ERASURE_JOURNAL_PREFIX = 'erasure-journal/'
export const ERASURE_JOURNAL_RETENTION_DAYS = 15

export interface ErasureJournalEntry {
  v: 1
  tenantId: string
  tombstone: string
  memberIdHash: string
  /** ISO-8601, UTC. */
  at: string
}

/** Domain-separated hash of a member row id. */
export function memberIdHash(tenantId: string, memberId: string): string {
  return createHash('sha256').update(`erasure-journal/v1\0${tenantId}\0${memberId}`).digest('hex')
}

// `20261210T190501Z` : sortable, and free of characters some S3 front ends treat specially.
const compactTime = (d: Date): string => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '')
const parseCompact = (s: string): Date | null => {
  const m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/.exec(s)
  return m ? new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!, +m[4]!, +m[5]!, +m[6]!)) : null
}

/** One place entries live: a store and the prefix inside it. */
export interface JournalLocation { storage: StorageDriver; prefix: string; /** A bucket of its own: created on first write. */ ownBucket?: boolean }
/** Where entries are written, and the older places that are still read (and cleaned). */
export interface JournalTarget { write: JournalLocation; legacy: JournalLocation[] }

const normalizePrefix = (raw: string | undefined): string => {
  const p = (raw ?? '').trim().replace(/^\/+/, '')
  if (!p) return ERASURE_JOURNAL_PREFIX
  return p.endsWith('/') ? p : `${p}/`
}

const targets = new WeakMap<StorageDriver, { key: string; target: JournalTarget }>()

/**
 * Where the journal lives, from `ERASURE_JOURNAL_BUCKET` / `ERASURE_JOURNAL_PREFIX` (read at call
 * time). `data` is the data bucket's driver.
 */
export function journalTargetFor(data: StorageDriver): JournalTarget {
  const bucket = process.env.ERASURE_JOURNAL_BUCKET?.trim() || ''
  const prefix = normalizePrefix(process.env.ERASURE_JOURNAL_PREFIX)
  const key = `${bucket}\0${prefix}`
  const hit = targets.get(data)
  if (hit?.key === key) return hit.target
  const legacy: JournalLocation = { storage: data, prefix: ERASURE_JOURNAL_PREFIX }
  const write: JournalLocation = bucket ? { storage: new LogicalStorageDriver({ bucket }), prefix, ownBucket: true } : { storage: data, prefix }
  const sameAsLegacy = !bucket && prefix === ERASURE_JOURNAL_PREFIX
  const target: JournalTarget = { write, legacy: sameAsLegacy ? [] : [legacy] }
  targets.set(data, { key, target })
  return target
}

const asTarget = (s: StorageDriver | JournalTarget): JournalTarget => ('write' in s ? s : journalTargetFor(s))
const everyLocation = (t: JournalTarget): JournalLocation[] => [t.write, ...t.legacy]
const ensured = new WeakSet<StorageDriver>()

/** `<prefix><tenant>/<time>-<tombstone>.json`: listable per workspace, ordered by time. */
export function journalKey(e: Pick<ErasureJournalEntry, 'tenantId' | 'tombstone' | 'at'>, prefix: string = ERASURE_JOURNAL_PREFIX): string {
  return `${prefix}${e.tenantId}/${compactTime(new Date(e.at))}-${e.tombstone}.json`
}

/** The write time, parsed from the key so the prune need not read every object. */
export function journalKeyTime(key: string): Date | null {
  const name = key.slice(key.lastIndexOf('/') + 1)
  return parseCompact(name.slice(0, name.indexOf('-')))
}

export function newJournalEntry(args: { tenantId: string; tombstone: string; memberId: string; at?: Date }): ErasureJournalEntry {
  return {
    v: 1,
    tenantId: args.tenantId,
    tombstone: args.tombstone,
    memberIdHash: memberIdHash(args.tenantId, args.memberId),
    at: (args.at ?? new Date()).toISOString(),
  }
}

export async function writeJournalEntry(where: StorageDriver | JournalTarget, entry: ErasureJournalEntry): Promise<string> {
  const { storage, prefix, ownBucket } = asTarget(where).write
  const key = journalKey(entry, prefix)
  // A dedicated bucket is created on first use.
  if (ownBucket && !ensured.has(storage)) {
    await storage.ensureBucket()
    ensured.add(storage)
  }
  await storage.putObject(key, new TextEncoder().encode(JSON.stringify(entry)), 'application/json')
  return key
}

function parseEntry(bytes: Uint8Array): ErasureJournalEntry | null {
  try {
    const e = JSON.parse(new TextDecoder().decode(bytes)) as Partial<ErasureJournalEntry>
    if (e.v !== 1 || typeof e.tenantId !== 'string' || typeof e.tombstone !== 'string'
      || typeof e.memberIdHash !== 'string' || typeof e.at !== 'string') return null
    return e as ErasureJournalEntry
  } catch {
    return null
  }
}

export interface JournalListing {
  entries: { key: string; entry: ErasureJournalEntry; where: JournalLocation }[]
  /** Keys that are not a readable entry. The replay reports them. */
  unreadable: string[]
}

/** Every entry (of one workspace, when `tenantId` is given), oldest first. */
export async function listJournal(where: StorageDriver | JournalTarget, opts: { tenantId?: string } = {}): Promise<JournalListing> {
  const out: JournalListing = { entries: [], unreadable: [] }
  for (const loc of everyLocation(asTarget(where))) {
    const prefix = opts.tenantId ? `${loc.prefix}${opts.tenantId}/` : loc.prefix
    const keys = (await loc.storage.listObjects(prefix)).sort()
    for (const key of keys) {
      const entry = parseEntry(await loc.storage.getObject(key))
      if (entry) out.entries.push({ key, entry, where: loc })
      else out.unreadable.push(key)
    }
  }
  out.entries.sort((a, b) => a.entry.at.localeCompare(b.entry.at))
  return out
}

/**
 * Delete the entries naming this member row, after a failed erasure or a cancel, so a replay cannot
 * erase them.
 */
export async function forgetJournalEntriesFor(where: StorageDriver | JournalTarget, tenantId: string, memberId: string): Promise<number> {
  const hash = memberIdHash(tenantId, memberId)
  const { entries } = await listJournal(where, { tenantId })
  let n = 0
  for (const { key, entry, where: loc } of entries) {
    if (entry.memberIdHash !== hash) continue
    await loc.storage.deleteObject(key)
    n += 1
  }
  return n
}

/** Delete entries older than the retention. Returns how many keys were looked at and how many went. */
export async function pruneJournal(where: StorageDriver | JournalTarget, now = new Date()): Promise<{ scanned: number; deleted: number }> {
  const cutoff = now.getTime() - ERASURE_JOURNAL_RETENTION_DAYS * 86_400_000
  let scanned = 0
  let deleted = 0
  for (const loc of everyLocation(asTarget(where))) {
    const keys = await loc.storage.listObjects(loc.prefix)
    scanned += keys.length
    for (const key of keys) {
      const at = journalKeyTime(key)
      // Keep undatable keys, since dropping one could lose a live entry.
      if (at && at.getTime() < cutoff) {
        await loc.storage.deleteObject(key)
        deleted += 1
      }
    }
  }
  return { scanned, deleted }
}
