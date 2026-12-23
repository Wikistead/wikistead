// Keeps Hocuspocus (2.15.3) from unloading a document that is still in use. Three upstream unload
// paths can leave a client connected and acknowledged while nothing it types is stored:
//
//   1. The Redis extension unloads a document one second after a disconnect if it has no
//      connections, including one that is still loading (e.g. during a page reload).
//   2. The unload after a store deletes the map entry by name, which may already belong to a
//      newer document.
//   3. A document is unloaded while its store is still running. The next client loads the old row
//      and its first edit overwrites the pending write.
//
// All three go through `unloadDocument`, which is what is guarded here.
import type { Extension, Hocuspocus, Document } from "@hocuspocus/server";
import { Redis } from "@hocuspocus/extension-redis";

const GUARDED = Symbol.for("wikistead.unload-guard");

export function installUnloadGuard(instance: Hocuspocus): void {
  // Installed by the extension and again by `createCollabServer`. Wrapping twice would wait twice.
  if ((instance as unknown as Record<symbol, unknown>)[GUARDED]) return;
  (instance as unknown as Record<symbol, unknown>)[GUARDED] = true;
  const unload = instance.unloadDocument.bind(instance);
  const load = instance.loadDocument.bind(instance);
  const hooks = instance.hooks.bind(instance);
  const storing = new Map<Document, Promise<unknown>>();
  // Up to three callers request the same unload (last close, end of store, Redis look-back).
  // Coalesce them so `afterUnloadDocument` fires once. The open-document cap releases a slot there.
  const unloading = new Map<Document, Promise<void>>();
  const once = (document: Document, run: () => Promise<void>): Promise<void> => {
    const inFlight = unloading.get(document);
    if (inFlight) return inFlight;
    const p = run().finally(() => { if (unloading.get(document) === p) unloading.delete(document); });
    unloading.set(document, p);
    return p;
  };

  const isCurrent = (document: Document) => instance.documents.get(document.name) === document; // case 2

  const guardedUnload = async (document: Document) => {
    if (!isCurrent(document)) return;
    // Case 1. Not a leak: the connection being opened unloads it when it closes.
    if (instance.loadingDocuments.has(document.name)) return;
    // Case 3. The document stays reachable while its store runs, so a new client joins it.
    for (let write; (write = storing.get(document)); ) await write.catch(() => {});
    if (!isCurrent(document) || document.getConnectionsCount() > 0) return;
    await unload(document);
  };
  instance.unloadDocument = (document) => once(document, () => guardedUnload(document));
  markGuarded(instance.unloadDocument);

  // The library's cleanup after a failed load calls `unloadDocument` while the name is still marked
  // as loading, which the guard skips. Evict it here so the next client does not get an empty doc.
  instance.loadDocument = async (documentName, ...rest) => {
    try {
      return await load(documentName, ...rest);
    } catch (e) {
      const failed = instance.documents.get(documentName);
      if (failed) {
        await unloading.get(failed)?.catch(() => {});
        if (isCurrent(failed)) await once(failed, () => unload(failed));
      }
      throw e;
    }
  };
  markGuarded(instance.loadDocument);

  instance.hooks = ((name: Parameters<typeof hooks>[0], payload: never, callback?: never) => {
    const run = hooks(name, payload, callback);
    if (name === "onStoreDocument") {
      const { document } = payload as { document: Document };
      storing.set(document, run);
      const done = () => { if (storing.get(document) === run) storing.delete(document); };
      run.then(done, done);
    }
    return run;
  }) as typeof instance.hooks;
  markGuarded(instance.hooks);
}

const markGuarded = (fn: object) => { (fn as Record<symbol, unknown>)[GUARDED] = true; };
const isGuarded = (fn: unknown) => typeof fn === "function" && (fn as unknown as Record<symbol, unknown>)[GUARDED] === true;

export const unloadGuardExtension: Extension = {
  extensionName: "unload-guard",
  // Runs from the constructor, before the server listens.
  onConfigure: async ({ instance }) => { installUnloadGuard(instance); },
};

/**
 * The Redis extension with two changes to its delayed unload:
 *
 * - Upstream unsubscribes before asking for the unload. If the unload is declined (case 3), the
 *   document stays in memory without a subscription and drifts from other servers. Here the
 *   unsubscribe happens in `afterUnloadDocument`, after an unload that actually ran.
 * - A pending delayed unload is cancelled when the document is loaded again (case 1).
 */
export class PageRedis extends Redis {
  readonly lookBacks = new Map<string, NodeJS.Timeout>();

  // Upstream declares `onDisconnect` as an instance property, so this one replaces it.
  override onDisconnect = async ({ documentName }: Parameters<Redis["onDisconnect"]>[0]) => {
    clearTimeout(this.lookBacks.get(documentName));
    const lookBack = setTimeout(() => {
      this.lookBacks.delete(documentName);
      const document = this.instance.documents.get(documentName);
      if (!document || document.getConnectionsCount() > 0) return;
      void this.instance.unloadDocument(document);
    }, this.configuration.disconnectDelay);
    this.lookBacks.set(documentName, lookBack);
  };

  override async afterLoadDocument(data: Parameters<Redis["afterLoadDocument"]>[0]) {
    clearTimeout(this.lookBacks.get(data.documentName));
    this.lookBacks.delete(data.documentName);
    return super.afterLoadDocument(data);
  }

  async afterUnloadDocument({ documentName }: { documentName: string }) {
    // A document reopened under the same name keeps the subscription. One still loading is not in
    // the map yet. It subscribes in its own `afterLoadDocument`, which Redis orders after this.
    if (this.instance.documents.has(documentName)) return;
    this.sub.unsubscribe(this["subKey"](documentName), (error?: unknown) => {
      if (error) console.error("[collab:redis] unsubscribe failed:", error);
    });
  }

  override async onDestroy() {
    for (const lookBack of this.lookBacks.values()) clearTimeout(lookBack);
    this.lookBacks.clear();
    return super.onDestroy();
  }
}

/**
 * Throws at start-up if the guard is missing or a Redis extension is not `PageRedis`, including when
 * a newer extension-redis renamed something `PageRedis` relies on.
 */
export function assertUnloadGuard(instance: Hocuspocus): void {
  const problems: string[] = [];
  // Check the methods themselves: something may have replaced one after the install ran.
  for (const name of ["unloadDocument", "loadDocument", "hooks"] as const) {
    if (!isGuarded(instance[name])) problems.push(`the unload guard is not installed (${name})`);
  }
  for (const extension of instance.configuration.extensions) {
    if (!(extension instanceof Redis)) continue;
    if (!(extension instanceof PageRedis)) { problems.push("a Redis extension is not PageRedis"); continue; }
    if (typeof extension["subKey"] !== "function") problems.push("extension-redis has no subKey()");
  }
  if (problems.length > 0) throw new Error(`[collab] refusing to start (unload guard): ${problems.join("; ")}`);
}
