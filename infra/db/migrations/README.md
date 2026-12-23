# Migrations

Files here are applied in filename order by `apps/server/src/migrate.ts` and recorded with a checksum in
`schema_migrations`. A migration that has been merged to the main branch is never renamed or deleted, and its SQL never changes
(`pnpm lint:landed-migrations`); make a new one instead.

Comments and whitespace in a merged migration may change. The recorded checksum (`v2:` + sha256) is taken over the
SQL with comments and `COMMENT ON` statements removed and whitespace outside literals collapsed, so rewording a
comment or a catalog description keeps it. Any other text inside string literals, quoted identifiers and
dollar-quoted bodies is SQL: a default value or a comment inside a function body cannot change. A reworded
`COMMENT ON` only reaches a fresh install; add a new migration that sets the same text for existing databases.

The runner also accepts a raw sha256 checksum, the format of the first checksum column. `legacy-checksums.json` lists,
for each migration, raw checksums with the v2 checksum of the same text. The runner accepts a raw record when the
file still normalizes to that v2 value. The ledger only grows.

## Numbering

Files apply in order of their full name, so numbers only need to sort and need not be contiguous.
058, 066, 067, 075 and 125 each have two files, because two changes picked the same number at the same
time. Both files apply, in name order, and they keep their names because a merged migration is never
renamed.
Some numbers are unused.

A new migration takes the next number after the highest one here.

## A new migration must be readable by the previous release

A rollout runs the migrate Job first and replaces pods afterwards, one at a time. For that window the previous
release's pods serve traffic against the new schema, and a rollback leaves the older release on it for good. So every
migration is an **expand** step, and a **contract** step comes one release later:

1. Release N (expand): add the column, table or index; keep the old shape; write both if the meaning moves.
2. Release N+1: stop reading and writing the old shape in code.
3. Release N+2 (contract): drop, rename or narrow it, once N-1 is no longer running anywhere.

Never, in the release that stops using a column: drop or rename it, change its type, drop its table, or add
`NOT NULL` to something the previous release may still insert as NULL. Adding a column that old code does not
supply needs a `DEFAULT`.

`pnpm lint:migration-compat` flags `DROP COLUMN`, `RENAME COLUMN`, `RENAME TO`, `DROP TABLE`,
`ALTER COLUMN ... TYPE` and `SET NOT NULL` in migrations that are new on the branch. For a real contract step, put a
comment on the statement naming the earlier release that already stopped using it:

```sql
-- compat: ok, v0.1.0 stopped using it
ALTER TABLE pages DROP COLUMN legacy_title;
```

A bare `-- compat: ok` without a `vX.Y.Z` is not accepted.
