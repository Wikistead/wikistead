// Reports Hocuspocus hook failures to error tracking. Hocuspocus logs only `error.message` and turns a
// failed load or authentication into a closed socket, so every `on*` / `before*` / `after*` hook is
// wrapped to report the error and rethrow it unchanged. Deliberate refusals (forbidden, a client-facing
// `reason`, a token rejected by jose) are not reported.
import type { Extension } from "@hocuspocus/server";
import { captureError } from "@wikistead/hooks";

const HOOK_NAME = /^(on|before|after)[A-Z]/;

/** A refusal the hook throws on purpose, as opposed to something that broke. */
export function isExpectedRefusal(err: unknown): boolean {
  if (err === null || err === undefined) return true; // Hocuspocus's own "stop the chain" signal
  const e = err as { message?: unknown; reason?: unknown; code?: unknown };
  if (typeof e.reason === "string" && e.reason !== "") return true;
  if (typeof e.code === "string" && e.code.startsWith("ERR_JW")) return true; // jose: ERR_JWT_EXPIRED, ERR_JWS_INVALID, ...
  const msg = typeof e.message === "string" ? e.message : "";
  return msg.startsWith("forbidden:") || msg.startsWith("bad document name:");
}

function wrap(name: string, fn: (...a: unknown[]) => unknown): (...a: unknown[]) => unknown {
  return function wrapped(this: unknown, ...args: unknown[]) {
    const report = (err: unknown) => {
      if (!isExpectedRefusal(err)) captureError(err, { worker: `collab:${name}` });
    };
    let out: unknown;
    try {
      out = fn.apply(this, args);
    } catch (err) {
      report(err);
      throw err;
    }
    if (out && typeof (out as Promise<unknown>).then === "function") {
      return (out as Promise<unknown>).then(undefined, (err: unknown) => {
        report(err);
        throw err;
      });
    }
    return out;
  };
}

/**
 * Wraps the hook functions of `target` in place (own properties, so a class instance keeps its prototype and
 * its `this`). Idempotent.
 */
export function captureHookErrors<T extends object>(target: T): T {
  const marked = target as T & { __errorCaptureWrapped?: true };
  if (marked.__errorCaptureWrapped) return target;
  const names = new Set<string>();
  for (let o: object | null = target; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const n of Object.getOwnPropertyNames(o)) if (HOOK_NAME.test(n)) names.add(n);
  }
  const rec = target as unknown as Record<string, unknown>;
  for (const n of names) {
    const fn = rec[n];
    if (typeof fn === "function") rec[n] = wrap(n, fn as (...a: unknown[]) => unknown);
  }
  Object.defineProperty(target, "__errorCaptureWrapped", { value: true, enumerable: false });
  return target;
}

export function captureExtensionErrors(extensions: Extension[]): Extension[] {
  return extensions.map((e) => captureHookErrors(e));
}
