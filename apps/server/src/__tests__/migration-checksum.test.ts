// The v2 migration checksum: comments and whitespace do not count, anything Postgres reads does.
import { readFileSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, it, expect } from 'vitest'
import {
  judgeRecordedChecksum,
  legacyChecksum,
  legacyEntry,
  migrationChecksum,
  normalizeSql,
  parseLegacyLedger,
} from '../db/migration-checksum.js'

const migrationsDir = join(dirname(fileURLToPath(import.meta.url)), '../../../../infra/db/migrations')

const same = (a: string, b: string) => expect(migrationChecksum(a), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`).toBe(migrationChecksum(b))
const differ = (a: string, b: string) => expect(migrationChecksum(a), `${JSON.stringify(a)} vs ${JSON.stringify(b)}`).not.toBe(migrationChecksum(b))

describe('normalizeSql', () => {
  it('drops line and block comments, nested block comments included', () => {
    expect(normalizeSql('-- header\nCREATE TABLE t (id int); -- trailing\n')).toBe('CREATE TABLE t (id int);')
    expect(normalizeSql('SELECT /* outer /* inner */ still outer */ 1;')).toBe('SELECT 1;')
  })

  it('turns a comment between tokens into a space, so it never joins them', () => {
    expect(normalizeSql('SELECT a/* x */FROM t')).toBe('SELECT a FROM t')
    differ('SELECT a/* x */b', 'SELECT ab')
  })

  it('collapses whitespace outside literals', () => {
    same('CREATE TABLE t (\n  id int,\n\n  name text\n);\n', 'CREATE TABLE t ( id int, name text );')
  })

  it('treats a comment rewrite as no change', () => {
    same(
      '-- Migration 1 (old wording)\nALTER TABLE t ADD COLUMN c int; -- why\n',
      '-- Adds c.\nALTER TABLE t ADD COLUMN c int;\n',
    )
  })

  it('drops whole COMMENT ON statements, whose text is a catalog description like a comment', () => {
    same(
      "ALTER TABLE t ADD COLUMN c int;\nCOMMENT ON COLUMN t.c IS 'NULL = never (old wording)';\n",
      "ALTER TABLE t ADD COLUMN c int;\ncomment  on column t.c is 'NULL = never';\n",
    )
    same("COMMENT ON TABLE t IS 'a; b';\nCREATE INDEX i ON t (a);", 'CREATE INDEX i ON t (a);')
    same('ALTER TABLE t ADD COLUMN c int; CREATE INDEX i ON t (c);', "ALTER TABLE t ADD COLUMN c int; COMMENT ON COLUMN t.c IS 'x'; CREATE INDEX i ON t (c);")
    expect(normalizeSql("CREATE TABLE t (id int); COMMENT ON TABLE t IS 'x';")).toBe('CREATE TABLE t (id int);')
  })

  it('keeps every other statement and every other literal, including a COMMENT ON inside a body', () => {
    differ("INSERT INTO t VALUES ('old');", "INSERT INTO t VALUES ('new');")
    differ("ALTER TABLE t ALTER COLUMN c SET DEFAULT 'a';", "ALTER TABLE t ALTER COLUMN c SET DEFAULT 'b';")
    differ("SELECT 1 AS comment; COMMENT ON TABLE t IS 'x';", "SELECT 2 AS comment; COMMENT ON TABLE t IS 'x';")
    differ("DO $$ BEGIN COMMENT ON TABLE t IS 'a'; END $$;", "DO $$ BEGIN COMMENT ON TABLE t IS 'b'; END $$;")
    // A `;` inside the body does not end a statement, so the COMMENT ON after it is not split off.
    differ("DO $$ BEGIN NULL; COMMENT ON TABLE t IS 'a'; END $$;", "DO $$ BEGIN NULL; COMMENT ON TABLE t IS 'b'; END $$;")
  })

  it('copies standard strings byte for byte, counting comment markers and spacing inside them', () => {
    expect(normalizeSql("SELECT '-- not a comment', '/* nor this */';")).toBe("SELECT '-- not a comment', '/* nor this */';")
    differ("SELECT 'a  b';", "SELECT 'a b';")
    expect(normalizeSql("SELECT 'it''s -- still a string';")).toBe("SELECT 'it''s -- still a string';")
  })

  it("reads backslash escapes only in E'' strings", () => {
    expect(normalizeSql("SELECT E'it\\'s -- string';")).toBe("SELECT E'it\\'s -- string';")
    // In a standard string a backslash is an ordinary character, so the quote after it closes the string.
    expect(normalizeSql("SELECT 'a\\' -- comment\n;")).toBe("SELECT 'a\\' ;")
    // A word ending in E before a quote is not an E-string prefix.
    expect(normalizeSql("SELECT TYPE'a\\' -- comment\n;")).toBe("SELECT TYPE'a\\' ;")
  })

  it('copies quoted identifiers byte for byte', () => {
    expect(normalizeSql('SELECT "a -- b", "x""y" FROM t;')).toBe('SELECT "a -- b", "x""y" FROM t;')
  })

  it('copies dollar-quoted bodies byte for byte, comments inside them included', () => {
    const fn = (body: string) => `CREATE FUNCTION f() RETURNS void LANGUAGE plpgsql AS $$\nBEGIN\n  ${body}\nEND;\n$$;`
    expect(normalizeSql(fn('-- inside'))).toContain('-- inside')
    differ(fn('-- one'), fn('-- two'))
    differ(fn('PERFORM 1;'), fn('PERFORM  1;'))
    expect(normalizeSql('DO $body$ /* kept */ BEGIN NULL; END $body$; -- dropped')).toBe('DO $body$ /* kept */ BEGIN NULL; END $body$;')
    // A tag must match exactly: $a$ does not close $ab$.
    expect(normalizeSql('SELECT $ab$ x $a$ -- y $ab$;')).toBe('SELECT $ab$ x $a$ -- y $ab$;')
  })

  it('does not read a positional parameter or an identifier with $ as a dollar quote', () => {
    expect(normalizeSql('SELECT $1, $2 -- c\n;')).toBe('SELECT $1, $2 ;')
    expect(normalizeSql('SELECT a$b$ -- c\n;')).toBe('SELECT a$b$ ;')
  })

  it('changes on any SQL change', () => {
    differ('ALTER TABLE t ADD COLUMN c int;', 'ALTER TABLE t ADD COLUMN c bigint;')
    differ('CREATE INDEX i ON t (a);', 'CREATE INDEX i ON t (b);')
    differ('SELECT 1;', 'SELECT 1')
  })

  it('every shipped migration normalizes to a fixed point with no stray comment', () => {
    const files = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql'))
    expect(files.length).toBeGreaterThanOrEqual(215)
    for (const f of files) {
      const n = normalizeSql(readFileSync(join(migrationsDir, f), 'utf8'))
      expect(normalizeSql(n), f).toBe(n)
    }
  })
})

describe('judgeRecordedChecksum', () => {
  const original = '-- Migration 9 (ref)\nALTER TABLE t ADD COLUMN c int;\n'
  const commentOnly = '-- Adds c.\nALTER TABLE t ADD COLUMN c int;\n'
  const semantic = '-- Adds c.\nALTER TABLE t ADD COLUMN c bigint;\n'
  const ledger = { '009_c.sql': [legacyEntry(original)] }

  it('accepts a v2 value equal to the current content', () => {
    expect(judgeRecordedChecksum('009_c.sql', migrationChecksum(original), commentOnly, {}).kind).toBe('match')
  })

  it('accepts a raw value equal to the current bytes without a ledger', () => {
    expect(judgeRecordedChecksum('009_c.sql', legacyChecksum(original), original, {}).kind).toBe('legacy-match')
  })

  it('accepts a ledgered raw value after a comment-only edit', () => {
    expect(judgeRecordedChecksum('009_c.sql', legacyChecksum(original), commentOnly, ledger).kind).toBe('legacy-match')
  })

  it('refuses a ledgered raw value once the SQL changed', () => {
    expect(judgeRecordedChecksum('009_c.sql', legacyChecksum(original), semantic, ledger).kind).toBe('mismatch')
  })

  it('refuses a raw value the ledger does not list for this file', () => {
    expect(judgeRecordedChecksum('009_c.sql', legacyChecksum(original), commentOnly, {}).kind).toBe('mismatch')
    expect(judgeRecordedChecksum('010_other.sql', legacyChecksum(original), commentOnly, ledger).kind).toBe('mismatch')
  })

  it('refuses a v2 value once the SQL changed, even if the ledger lists the old text', () => {
    expect(judgeRecordedChecksum('009_c.sql', migrationChecksum(original), semantic, ledger).kind).toBe('mismatch')
  })
})

describe('parseLegacyLedger', () => {
  it('refuses malformed ledgers', () => {
    expect(() => parseLegacyLedger('[]')).toThrow()
    expect(() => parseLegacyLedger('{"a.sql": ["abc"]}')).toThrow()
    expect(() => parseLegacyLedger(`{"a.sql": [{"raw": "${'a'.repeat(64)}", "v2": "${'b'.repeat(64)}"}]}`)).toThrow()
  })
})
