// Periodic re-authorization of open collab connections, members and guests.
//
// Hocuspocus authenticates only at connect. Revocation and link expiry have their own fast paths.
// Any other loss of access (removed from a space, page made private, edit reduced to view) is
// caught here by re-running reauthorize() (authenticate.ts):
//   "close":     close the connection. The reconnect meets the connect check.
//   "read-only": the workspace is being removed. Set readOnly at once (it is read per message),
//                 then close so the client reconnects and learns it is read-only.
//   "keep":      nothing.
//
// One pass every COLLAB_REAUTH_INTERVAL_MS (±25% jitter). Connections in a room that share a
// principal and write state are checked once, and membership once per member per pass. Passes
// never overlap. An OpenFGA error is not a denial: the connection is kept and checked next pass.
import type { Extension, onListenPayload } from "@hocuspocus/server";
import { reauthorize, type AuthResult, type Reauth } from "./authenticate.js";
import { captureError } from "@wikistead/hooks";

export const DEFAULT_REAUTH_INTERVAL_MS = 45_000;
const MIN_REAUTH_INTERVAL_MS = 200;
const MAX_REAUTH_INTERVAL_MS = 600_000;

export function reauthIntervalMs(): number {
  const raw = process.env.COLLAB_REAUTH_INTERVAL_MS;
  if (raw == null || raw === "") return DEFAULT_REAUTH_INTERVAL_MS;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < MIN_REAUTH_INTERVAL_MS || n > MAX_REAUTH_INTERVAL_MS) {
    console.warn(
      `COLLAB_REAUTH_INTERVAL_MS=${JSON.stringify(raw)} is not an integer in ${MIN_REAUTH_INTERVAL_MS}..${MAX_REAUTH_INTERVAL_MS} — using ${DEFAULT_REAUTH_INTERVAL_MS}`,
    );
    return DEFAULT_REAUTH_INTERVAL_MS;
  }
  return n;
}

export interface ReauthConnection {
  context?: unknown;
  readOnly: boolean;
  close: () => void;
}

export interface ReauthDocument<C extends ReauthConnection = ReauthConnection> {
  getConnections: () => C[];
}

// `pass` carries per-pass memos (tenant membership) so one pass asks a repeated question once.
export type Verify = (
  context: AuthResult,
  readOnlyNow: boolean,
  documentName: string,
  pass: { membership: Map<string, Promise<boolean>> },
) => Promise<Reauth>;

export interface ReauthPassResult {
  checks: number;
  closed: number;
  downgraded: number;
  errors: number;
}

function principalKey(context: unknown, readOnly: boolean): string | null {
  const p = (context as Partial<AuthResult> | undefined)?.principal;
  if (!p) return null;
  const id = p.kind === "guest" ? p.shareLinkId : p.kind === "member" ? p.userId : undefined;
  if (!id) return null;
  return `${p.kind}\u0000${p.tenantId}\u0000${id}\u0000${readOnly ? "ro" : "rw"}`;
}

async function eachLimited<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await fn(items[next++]);
  });
  await Promise.all(workers);
}

/** One re-authorization pass over every room on this pod. */
export async function reauthorizeDocuments<C extends ReauthConnection>(
  documents: Map<string, ReauthDocument<C>>,
  verify: Verify = reauthorize,
  opts: { concurrency?: number } = {},
): Promise<ReauthPassResult> {
  const result: ReauthPassResult = { checks: 0, closed: 0, downgraded: 0, errors: 0 };
  const pass = { membership: new Map<string, Promise<boolean>>() };
  const rooms = [...documents.entries()];
  await eachLimited(rooms, opts.concurrency ?? 8, async ([documentName, document]) => {
    const groups = new Map<string, C[]>();
    for (const conn of document.getConnections()) {
      // No principal (e.g. an in-process direct connection): nothing to re-check.
      const key = principalKey(conn.context, conn.readOnly);
      if (!key) continue;
      const group = groups.get(key);
      if (group) group.push(conn);
      else groups.set(key, [conn]);
    }
    for (const conns of groups.values()) {
      const first = conns[0];
      let verdict: Reauth;
      try {
        result.checks++;
        verdict = await verify(first.context as AuthResult, first.readOnly, documentName, pass);
      } catch {
        result.errors++;
        continue; // an outage is not a denial
      }
      if (verdict === "keep") continue;
      for (const conn of conns) {
        try {
          if (verdict === "read-only") {
            conn.readOnly = true; // applies to the next message
            result.downgraded++;
          } else {
            result.closed++;
          }
          conn.close();
        } catch (err) {
          console.error(`[reauth] close failed for ${documentName}:`, err);
        }
      }
    }
  });
  return result;
}

/**
 * Runs one pass and logs its signals (collab has no metrics endpoint):
 *  - a warning when a pass takes longer than the interval;
 *  - `consecutiveErrorPasses=<n>` after a pass with OpenFGA errors, reset by a clean pass. Alert on
 *    it: connections have been kept without verification for n intervals.
 */
export function makePassRunner(opts: {
  intervalMs: number;
  verify?: Verify;
  now?: () => number;
  log?: Pick<Console, "warn" | "error">;
}) {
  const verify = opts.verify ?? reauthorize;
  const now = opts.now ?? (() => performance.now());
  const log = opts.log ?? console;
  const state = { consecutiveErrorPasses: 0 };
  const run = async <C extends ReauthConnection>(documents: Map<string, ReauthDocument<C>>): Promise<ReauthPassResult | null> => {
    const started = now();
    let r: ReauthPassResult | null = null;
    try {
      r = await reauthorizeDocuments(documents, verify);
    } catch (err) {
      captureError(err, { worker: "collab:reauth" }); // `log` is injectable and may not reach the console hook
      captureError(err, { worker: "collab:reauth" }); // `log` is injectable and may not reach the console hook
      log.error("[reauth] pass failed:", err);
    }
    const durationMs = Math.round(now() - started);
    if (durationMs > opts.intervalMs) {
      log.warn(`[reauth] pass took ${durationMs}ms over ${documents.size} rooms, longer than the ${opts.intervalMs}ms interval`);
    }
    if (!r || r.errors > 0) {
      state.consecutiveErrorPasses++;
      log.error(
        `[reauth] ${r ? `${r.errors} of ${r.checks}` : "all"} re-authorization checks failed; connections kept, retrying next pass consecutiveErrorPasses=${state.consecutiveErrorPasses}`,
      );
    } else {
      state.consecutiveErrorPasses = 0;
    }
    return r;
  };
  return Object.assign(run, { state });
}

export function makeReauthExtension(
  opts: { intervalMs?: number; verify?: Verify; random?: () => number } = {},
): Extension {
  const intervalMs = opts.intervalMs ?? reauthIntervalMs();
  const verify = opts.verify ?? reauthorize;
  const random = opts.random ?? Math.random;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  const runPass = makePassRunner({ intervalMs, verify });

  const schedule = (instance: onListenPayload["instance"]) => {
    if (stopped) return;
    const delay = Math.round(intervalMs * (0.75 + 0.5 * random()));
    timer = setTimeout(async () => {
      try {
        await runPass(instance.documents as never);
      } finally {
        schedule(instance); // armed after this pass finishes, so passes never overlap
      }
    }, delay);
    timer.unref?.();
  };

  return {
    extensionName: "reauth",
    onListen: async ({ instance }: onListenPayload) => {
      if (timer === undefined) schedule(instance);
    },
    onDestroy: async () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}
