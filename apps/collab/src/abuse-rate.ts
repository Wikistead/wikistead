// Guest connect rate limits, per share link and per pseudonymous guest (never per IP). Applied after
// authenticate(), so an unauthorized token never touches a bucket. Unset limits mean unlimited and
// skip Valkey entirely.
import type IORedis from "ioredis";
import { withTenant } from "./db.js";
import { readIntEnv } from "@wikistead/hooks";

const WINDOW_S = readIntEnv("API_RATE_LIMIT_WINDOW_S", process.env.API_RATE_LIMIT_WINDOW_S, 60, { min: 0 });

// Fixed-window bucket, copied from apps/server rate-limit.ts (collab cannot import from apps/server).
export async function bumpRateBucket(valkey: IORedis, key: string, max: number, windowS: number): Promise<boolean> {
  if (max === Infinity) return true;
  const n = await valkey.incr(key);
  if (n === 1) await valkey.expire(key, windowS);
  return n <= max;
}

// Unset or non-positive (which would block every join) means unlimited.
export function normalizeRateMax(max: number | null | undefined): number {
  return max != null && max > 0 ? max : Infinity;
}

export interface ConnectCaps {
  linkMax: number;
  sessionMax: number;
}

export async function readConnectCaps(tenantId: string): Promise<ConnectCaps> {
  const rows = await withTenant(tenantId, (sql) => sql<{ abuse_connect_rate_link_max: number | null; abuse_connect_rate_session_max: number | null }[]>`
    SELECT abuse_connect_rate_link_max, abuse_connect_rate_session_max FROM tenant_settings WHERE tenant_id = ${tenantId}
  `);
  const row = rows[0];
  return { linkMax: normalizeRateMax(row?.abuse_connect_rate_link_max), sessionMax: normalizeRateMax(row?.abuse_connect_rate_session_max) };
}

// True when within both limits. The per-guest bucket is skipped for older tokens without an anonId.
export async function guestConnectRateAllowed(
  valkey: IORedis,
  caps: ConnectCaps,
  id: { tenantId: string; shareLinkId: string; anonId?: string },
): Promise<boolean> {
  const okLink = await bumpRateBucket(valkey, `rl:abuse:conn:link:${id.tenantId}:${id.shareLinkId}`, caps.linkMax, WINDOW_S);
  const okSession = id.anonId
    ? await bumpRateBucket(valkey, `rl:abuse:conn:anon:${id.tenantId}:${id.anonId}`, caps.sessionMax, WINDOW_S)
    : true;
  return okLink && okSession;
}
