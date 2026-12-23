// Graceful shutdown for a rolling update. Hocuspocus's own SIGTERM handling has no deadline, so a
// hanging store keeps destroy() pending until the pod is killed and nothing is written. This handles
// the signals instead (stopOnSignals is false) and, past the deadline, stores whatever is still resident.
import * as Y from "yjs";
import type { Hocuspocus } from "@hocuspocus/server";
import { parseDocName } from "./authenticate.js";
import { storeYdoc } from "./ydoc.js";
import { captureError, flushErrorTracking } from "@wikistead/hooks";

export interface ShutdownDeps {
  server: Pick<Hocuspocus, "destroy" | "documents">;
  /** Persists one resident document. Defaults to the same writer the publish-flush path uses. */
  store?: (documentName: string, doc: Y.Doc) => Promise<void>;
  exit?: (code: number) => void;
  /** How long destroy() may take before the fallback flush runs. Must sit inside terminationGracePeriodSeconds. */
  deadlineMs?: number;
  log?: (msg: string) => void;
}

export const DEFAULT_SHUTDOWN_DEADLINE_MS = 25_000;

const defaultStore = async (documentName: string, doc: Y.Doc) => {
  const { tenantId, pageId } = parseDocName(documentName);
  await storeYdoc(tenantId, pageId, Y.encodeStateAsUpdate(doc));
};

/** Builds the (idempotent) shutdown routine. Resolves to the exit code it asked for. */
export function makeShutdown(deps: ShutdownDeps): () => Promise<number> {
  const store = deps.store ?? defaultStore;
  const exit = deps.exit ?? ((code: number) => process.exit(code));
  const deadlineMs = deps.deadlineMs ?? DEFAULT_SHUTDOWN_DEADLINE_MS;
  const log = deps.log ?? ((m: string) => console.log(m));
  let running: Promise<number> | null = null;

  const run = async (): Promise<number> => {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<"timeout">((resolve) => {
      timer = setTimeout(() => resolve("timeout"), deadlineMs);
    });
    const outcome = await Promise.race([
      deps.server.destroy().then(
        () => "done" as const,
        (e: unknown) => {
          log(`[shutdown] destroy failed: ${String(e)}`);
          return "failed" as const;
        },
      ),
      timedOut,
    ]);
    clearTimeout(timer);
    let code = 0;
    if (outcome !== "done") {
      code = 1;
      // One document at a time, so one failing store does not stop the rest.
      const remaining = [...deps.server.documents.entries()];
      log(`[shutdown] ${outcome}; flushing ${remaining.length} resident document(s)`);
      for (const [name, doc] of remaining) {
        try {
          await store(name, doc as unknown as Y.Doc);
        } catch (e) {
          captureError(e, { worker: "collab:shutdown-flush" });
          captureError(e, { worker: "collab:shutdown-flush" });
          log(`[shutdown] flush failed for ${name}: ${String(e)}`);
        }
      }
    }
    await flushErrorTracking(1000); // no-op when reporting is off
    await flushErrorTracking(1000); // no-op when reporting is off
    exit(code);
    return code;
  };

  return () => (running ??= run());
}

/** Wires SIGTERM/SIGINT/SIGQUIT to the shutdown routine. */
export function installShutdownSignals(shutdown: () => Promise<number>): void {
  for (const sig of ["SIGTERM", "SIGINT", "SIGQUIT"] as const) {
    process.on(sig, () => {
      void shutdown();
    });
  }
}
