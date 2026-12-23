// If an unload is held for a running write and a user reopens the page, the page has to stay subscribed
// to the other server. Upstream unsubscribed before requesting the unload, and the two copies diverged.
import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import IORedis from "ioredis";
import { randomUUID } from "node:crypto";
import { Hocuspocus, type Extension } from "@hocuspocus/server";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { makeCollabConfig } from "../collab-config.js";
import { PageRedis, assertUnloadGuard } from "../unload-guard.js";

const NAME = "t:tenant_dev:p:page-redis-two-servers";
const LOOK_BACK_MS = 150;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
async function until(what: string, ok: () => boolean | Promise<boolean>, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await ok())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(10);
  }
}
const encode = (text: string) => { const d = new Y.Doc(); d.getText("content").insert(0, text); return Y.encodeStateAsUpdate(d); };
const decode = (state: Uint8Array) => { const d = new Y.Doc(); Y.applyUpdate(d, state); return d.getText("content").toString(); };

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

// Only the isolated test Valkey (from vitest.setup.ts), never the dev one on 6379.
const valkeyUrl = new URL(process.env.VALKEY_URL ?? "redis://unset");
if (process.env.WIKISTEAD_TEST_STACK !== "server-test" || valkeyUrl.port === "6379" || valkeyUrl.port === "") {
  throw new Error(`refusing to run against ${valkeyUrl.href}: not the isolated server-test Valkey`);
}

/** A shared fake database whose writes the test can block. */
function database() {
  let release: (() => void) | undefined;
  let gate: Promise<void> | undefined;
  const db = {
    row: encode("saved "),
    writing: 0,
    shut() { gate = new Promise((r) => { release = r; }); },
    open() { release?.(); gate = undefined; },
  };
  const extension: Extension = {
    async onLoadDocument({ document }) { Y.applyUpdate(document, db.row); },
    async onStoreDocument({ document }) {
      const state = Y.encodeStateAsUpdate(document);
      db.writing++;
      if (gate) await gate;
      db.writing--;
      db.row = state;
    },
  };
  return { db, extension };
}

async function server(prefix: string, db: Extension) {
  const redis = new PageRedis({
    host: valkeyUrl.hostname, port: Number(valkeyUrl.port || 6379), prefix, disconnectDelay: LOOK_BACK_MS,
  });
  const instance = new Hocuspocus({
    // the production extension list, so the real guard runs
    ...makeCollabConfig({ rateValkey: undefined as never, extensions: [redis, db] }),
    onAuthenticate: async () => ({}),
    quiet: true, port: 0, address: "127.0.0.1", debounce: 20,
  });
  await instance.listen();
  assertUnloadGuard(instance);
  cleanup.push(async () => { instance.server?.httpServer.close(); await redis.onDestroy(); });
  return instance;
}

function open(instance: Hocuspocus) {
  const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${instance.address.port}` });
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({ websocketProvider: socket, name: NAME, document: doc, token: "x" });
  let closed = false;
  const close = () => { if (!closed) { closed = true; provider.destroy(); socket.destroy(); } };
  cleanup.push(close);
  return { text: doc.getText("content"), close, synced: () => until("the client syncs", () => provider.isSynced) };
}

describe("PageRedis with the unload guard, two servers on one Redis", () => {
  it("keeps the page subscribed when a user reopens it during a held unload", async () => {
    const prefix = `pageredis-${randomUUID()}`;
    const { db, extension } = database();
    const a = await server(prefix, extension);
    const b = await server(prefix, extension);
    const probe = new IORedis(valkeyUrl.toString());
    cleanup.push(() => probe.quit());
    const listeners = async () => Number(((await probe.pubsub("NUMSUB", `${prefix}:${NAME}`)) as [string, number])[1]);

    const first = open(a);
    await first.synced();
    db.shut();
    first.text.insert(0, "first ");
    await until("the write is running", () => db.writing === 1);
    first.close();
    await until("the reader is gone", () => (a.documents.get(NAME)?.getConnectionsCount() ?? 0) === 0);
    await sleep(LOOK_BACK_MS * 3); // the look-back has fired, and the guard holds its unload

    const second = open(a); // the page is opened again on the same server before the write is done
    await second.synced();
    db.open();
    await until("the write is done", () => db.writing === 0 && decode(db.row) === "first saved ");
    expect(await listeners(), "server A is still subscribed to the page").toBe(1);

    const other = open(b);
    await other.synced();
    other.text.insert(0, "from B ");
    await until("what is typed on B reaches the reader on A", () => second.text.toString().includes("from B "));
    second.text.insert(0, "from A ");
    await until("and the other way", () => other.text.toString().includes("from A "));

    second.close();
    other.close();
    await until("both servers unload the page", () => !a.documents.has(NAME) && !b.documents.has(NAME));
    await until("and end their subscriptions", async () => (await listeners()) === 0);
  });
});
