import type { Sql } from 'postgres'
import { pool } from '../../db/pool.js'

/** The stored row behind a session id, or null once it is gone. */
export async function storedSession(sid: string): Promise<{ tenant_id: string; sub: string; data: Record<string, unknown> } | null> {
  const [row] = await pool<{ tenant_id: string; sub: string; data: Record<string, unknown> }[]>`
    SELECT tenant_id, sub, data FROM public.member_session_by_hash(sha256(convert_to(${sid}, 'UTF8')))`
  return row ?? null
}

/** How many sessions a member has stored. */
export async function storedSessionCount(tenantId: string, sub: string): Promise<number> {
  return pool.begin(async (tx) => {
    await tx`SELECT set_config('app.tenant_id', ${tenantId}, true)`
    const [row] = await tx<[{ n: number }]>`
      SELECT count(*)::int AS n FROM public.member_sessions WHERE tenant_id = ${tenantId} AND sub = ${sub}`
    return row.n
  }) as Promise<number>
}

/**
 * Run `fn` while the database refuses to delete this member's sessions (`fails`), or while one delete per
 * statement quietly takes nothing (`skips`, as when somebody else deleted the row first).
 */
export async function whileDeletes<R>(admin: Sql, how: 'fails' | 'skips', sub: string, fn: () => Promise<R>): Promise<R> {
  const body = how === 'fails'
    ? `RAISE EXCEPTION 'session delete refused'`
    : `IF OLD.id_hash = (SELECT id_hash FROM member_sessions WHERE sub = OLD.sub ORDER BY id_hash LIMIT 1) THEN RETURN NULL; END IF; RETURN OLD`
  await admin.unsafe(`CREATE OR REPLACE FUNCTION test_session_delete() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER AS $$ BEGIN ${body}; END $$`)
  await admin.unsafe(`CREATE TRIGGER test_session_delete BEFORE DELETE ON member_sessions FOR EACH ROW
    WHEN (OLD.sub = '${sub}') EXECUTE FUNCTION test_session_delete()`)
  try {
    return await fn()
  } finally {
    await admin`DROP TRIGGER test_session_delete ON member_sessions`
    await admin`DROP FUNCTION test_session_delete()`
  }
}
