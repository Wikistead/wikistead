// The database is an in-memory string with gates the test can hold shut, and the Redis extension's
// one-second look-back is invoked by hand.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import type IORedis from "ioredis";
import { Hocuspocus, type Extension } from "@hocuspocus/server";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { makeCollabConfig } from "../collab-config.js";
import { Redis } from "@hocuspocus/extension-redis";
import { PageRedis, assertUnloadGuard, installUnloadGuard } from "../unload-guard.js";

const NAME = "t:tenant_dev:p:unload-guard";
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(10);
  }
}
/** A gate that is open until it is closed. Whoever arrives while it is closed waits. */
function door() {
  let open: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  let waiting = 0;
  return {
    shut() { gate = new Promise((r) => { open = r; }); },
    open() { open?.(); gate = undefined; },
    get waiting() { return waiting; },
    async pass() { if (!gate) return; waiting++; await gate; waiting--; },
  };
}
const encode = (text: string) => { const d = new Y.Doc(); d.getText("content").insert(0, text); return Y.encodeStateAsUpdate(d); };
const decode = (state: Uint8Array) => { const d = new Y.Doc(); Y.applyUpdate(d, state); return d.getText("content").toString(); };

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

async function start() {
  const db = { row: encode("saved "), load: door(), store: door(), failLoads: 0 };
  const database: Extension = {
    async onLoadDocument({ document }) {
      const row = db.row; // read before the wait, as a query that started before a commit reads
      await db.load.pass();
      if (db.failLoads > 0) { db.failLoads--; throw new Error("database unavailable"); }
      Y.applyUpdate(document, row);
    },
    async onStoreDocument({ document }) {
      const state = Y.encodeStateAsUpdate(document);
      await db.store.pass();
      db.row = state;
    },
  };
  const server = new Hocuspocus({
    // the production configuration, so this fails if the guard is not installed
    ...makeCollabConfig({ rateValkey: undefined as unknown as IORedis, extensions: [database] }),
    onAuthenticate: async () => ({}),
    quiet: true, port: 0, address: "127.0.0.1", debounce: 20,
  });
  await server.listen();
  cleanup.push(() => server.server?.httpServer.close());
  const open = () => {
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.address.port}` });
    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({ websocketProvider: socket, name: NAME, document: doc, token: "x" });
    const text = doc.getText("content");
    let closed = false;
    const close = () => { if (!closed) { closed = true; provider.destroy(); socket.destroy(); } };
    cleanup.push(close);
    return { provider, text, close, synced: () => until("the client syncs", () => provider.isSynced) };
  };
  return { db, server, open };
}

describe("the unload guard", () => {
  it("keeps a document that is loading when the look-back finds nobody connected to it", async () => {
    const { db, server, open } = await start();
    db.load.shut();
    const reader = open();
    await until("the page is loading", () => db.load.waiting === 1);
    // what the Redis extension does a second after the previous client left
    await server.unloadDocument(server.documents.get(NAME)!);
    db.load.open();
    await reader.synced();

    reader.text.insert(0, "typed after a reload ");
    await until("the edit is stored", () => decode(db.row) === "typed after a reload saved ");
    expect(server.documents.has(NAME), "and a publish can find the document to flush").toBe(true);
  });

  it("does not remove the document that has taken an unloaded one's name", async () => {
    const { server, open } = await start();
    const first = open();
    await first.synced();
    const old = server.documents.get(NAME)!;
    first.close();
    await until("the page is unloaded", () => !server.documents.has(NAME));
    const second = open();
    await second.synced();
    const current = server.documents.get(NAME)!;
    expect(current).not.toBe(old);

    await server.unloadDocument(old); // a late unload that belongs to the first one
    expect(server.documents.get(NAME)).toBe(current);
  });

  it("does not let the next client load the row before a running write finishes", async () => {
    const { db, server, open } = await start();
    const first = open();
    await first.synced();
    db.store.shut();
    first.text.insert(0, "last words ");
    await until("the write is running", () => db.store.waiting === 1);
    first.close();
    await until("the first client is gone", () => (server.documents.get(NAME)?.getConnectionsCount() ?? 0) === 0);
    await sleep(50);

    const second = open();
    await second.synced();
    expect(second.text.toString()).toBe("last words saved ");
    db.store.open();
  });

  it("still unloads a page nobody has open, once its write is done", async () => {
    const { db, server, open } = await start();
    const only = open();
    await only.synced();
    db.store.shut();
    only.text.insert(0, "x ");
    await until("the write is running", () => db.store.waiting === 1);
    only.close();
    await sleep(50);
    db.store.open();
    await until("the page is unloaded", () => !server.documents.has(NAME));
    expect(decode(db.row)).toBe("x saved ");
  });

  it("does not keep the empty document of a load that failed", async () => {
    const { db, server, open } = await start();
    db.failLoads = 1;
    const refused = open();
    await until("the load fails", () => db.failLoads === 0);
    await until("nothing is left behind", () => !server.documents.has(NAME));
    refused.close();

    const next = open();
    await next.synced();
    expect(next.text.toString()).toBe("saved ");
  });
});

describe("the Redis look-back", () => {
  afterEach(() => { vi.useRealTimers(); });

  /** The extension with a recorder where its two Redis connections would be. */
  function redis() {
    const calls: string[] = [];
    const client = {
      on: () => {},
      publishBuffer: async () => 1,
      subscribe: (ch: string, cb: (e: null) => void) => { calls.push(`subscribe ${ch}`); cb(null); },
      unsubscribe: (ch: string) => { calls.push(`unsubscribe ${ch}`); },
    };
    return { calls, ext: new PageRedis({ createClient: () => client as never }) };
  }
  // As the server holds it between the load and the first connection.
  const page = Object.assign(new Y.Doc(), { name: NAME, getConnectionsCount: () => 0 });
  const instance = { debugger: { log: () => {} }, documents: new Map([[NAME, page]]), unloadDocument: vi.fn() };

  it("is forgotten when the page has been loaded again, so the page keeps its subscription", async () => {
    vi.useFakeTimers();
    const { calls, ext } = redis();
    await ext.onConfigure({ instance } as never);
    await ext.onDisconnect({ documentName: NAME } as never); // the visit before
    await ext.afterLoadDocument({ documentName: NAME, document: page } as never); // the page is opened again
    await vi.advanceTimersByTimeAsync(5_000);
    expect(calls).toEqual([`subscribe hocuspocus:${NAME}`]);
    expect(instance.unloadDocument).not.toHaveBeenCalled();
  });

  it("asks to unload an abandoned page without ending its subscription itself", async () => {
    vi.useFakeTimers();
    const { calls, ext } = redis();
    await ext.onConfigure({ instance } as never);
    await ext.onDisconnect({ documentName: NAME } as never);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(instance.unloadDocument).toHaveBeenCalledWith(page);
    // The unload can be declined (a write still running, a client arriving), and then the subscription stays.
    expect(calls).toEqual([]);
  });

  it("ends the subscription only once the page is really unloaded", async () => {
    const { calls, ext } = redis();
    const live = { debugger: { log: () => {} }, documents: new Map<string, unknown>(), loadingDocuments: new Map<string, unknown>() };
    await ext.onConfigure({ instance: live } as never);
    live.documents.set(NAME, page);
    await ext.afterUnloadDocument({ documentName: NAME });
    expect(calls, "a page opened again under the name keeps the subscription").toEqual([]);
    live.documents.clear();
    await ext.afterUnloadDocument({ documentName: NAME });
    expect(calls).toEqual([`unsubscribe hocuspocus:${NAME}`]);
    // A load still in `onCreateDocument` subscribes later, in its own afterLoadDocument. If that load
    // fails, nothing else would end a subscription left here.
    live.loadingDocuments.set(NAME, Promise.resolve());
    await ext.afterUnloadDocument({ documentName: NAME });
    expect(calls).toEqual([`unsubscribe hocuspocus:${NAME}`, `unsubscribe hocuspocus:${NAME}`]);
  });
});

describe("one eviction is one unload", () => {
  const original = process.env.TENANT_MAX_OPEN_DOCS;
  afterEach(() => {
    if (original === undefined) delete process.env.TENANT_MAX_OPEN_DOCS;
    else process.env.TENANT_MAX_OPEN_DOCS = original;
  });
  const page = (id: string) => `t:tenant_dev:p:unload-once-${id}`;
  const connection = { isAuthenticated: true, readOnly: false, requiresAuthentication: false };

  it("fires afterUnloadDocument once and keeps the cap when three callers meet during a write", async () => {
    process.env.TENANT_MAX_OPEN_DOCS = "2";
    let release!: () => void;
    const write = new Promise<void>((r) => { release = r; });
    const unloaded: string[] = [];
    const server = new Hocuspocus({
      ...makeCollabConfig({
        rateValkey: undefined as unknown as IORedis,
        extensions: [
          { async onStoreDocument() { await write; } },
          { async afterUnloadDocument({ documentName }) { unloaded.push(documentName); } },
        ],
      }),
      quiet: true,
    });
    const open = (id: string) => server.createDocument(page(id), {}, `s-${id}`, connection, {});
    await open("b"); // stays open throughout
    const a = await open("a");

    const store = server.hooks("onStoreDocument", { document: a, documentName: a.name } as never);
    // The last connection's close, the end of the write, and the Redis look-back, all during the write.
    const callers = [server.unloadDocument(a), server.unloadDocument(a), server.unloadDocument(a)];
    release();
    await store;
    await Promise.all(callers);
    expect(server.documents.has(a.name)).toBe(false);
    expect(unloaded, "afterUnloadDocument, where the cap releases a slot").toEqual([a.name]);

    await open("c"); // with "b": two open, the cap
    await expect(open("d"), "a third is refused: the eviction released one slot, not three").rejects.toMatchObject({
      reason: "tenant_open_document_limit",
    });
  });
});

describe("a failed load does not leave a subscription behind", () => {
  it("ends the subscription when the page that took the name fails to load", async () => {
    const subscribed = new Set<string>();
    const client = {
      on: () => {},
      publishBuffer: async () => 1,
      subscribe: (ch: string, cb: (e: null) => void) => { subscribed.add(ch); cb(null); },
      unsubscribe: (ch: string) => { subscribed.delete(ch); },
    };
    const redis = new PageRedis({ createClient: () => client as never });
    let fail = false;
    const server = new Hocuspocus({
      ...makeCollabConfig({
        rateValkey: undefined as unknown as IORedis,
        extensions: [redis, { async onLoadDocument() { if (fail) throw new Error("database unavailable"); } }],
      }),
      quiet: true,
    });
    const connection = { isAuthenticated: true, readOnly: false, requiresAuthentication: false };
    const channel = `hocuspocus:${NAME}`;
    await server.createDocument(NAME, {}, "s1", connection, {});
    expect(subscribed.has(channel)).toBe(true);
    // The old document's own unload left the subscription to the load that had taken the name ...
    server.documents.delete(NAME);
    // ... and that load fails.
    fail = true;
    await expect(server.createDocument(NAME, {}, "s2", connection, {})).rejects.toThrow("database unavailable");
    await until("the failed document is gone", () => !server.documents.has(NAME));
    expect(subscribed.has(channel), "nothing is left subscribed to a page nobody has in memory").toBe(false);
  });
});

describe("the start-up refuses to run without the guard", () => {
  const client = () => ({ on: () => {}, publishBuffer: async () => 1, subscribe: () => {}, unsubscribe: () => {} }) as never;

  it("refuses a server the guard was not installed in", () => {
    expect(() => assertUnloadGuard(new Hocuspocus({ quiet: true }))).toThrow(/unload guard is not installed/);
  });

  it("refuses upstream\'s Redis extension, which unsubscribes before the unload", () => {
    const server = new Hocuspocus({ quiet: true, extensions: [new Redis({ createClient: client })] });
    installUnloadGuard(server);
    expect(() => assertUnloadGuard(server)).toThrow(/not PageRedis/);
  });

  it("accepts the guard with PageRedis", () => {
    const server = new Hocuspocus({ quiet: true, extensions: [new PageRedis({ createClient: client })] });
    installUnloadGuard(server);
    expect(() => assertUnloadGuard(server)).not.toThrow();
  });
});
