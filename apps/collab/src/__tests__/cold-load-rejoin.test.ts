// A tab keeps its Y.Doc while disconnected. The server evicts the document, loads it again from
// storage, and the tab reconnects: both copies merge, so the loaded state has to keep the history
// the tab already holds. A state rebuilt from the text shows the page twice.
// Real server, real Database extension, real Postgres.
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import IORedis from "ioredis";
import postgres from "postgres";
import { Hocuspocus } from "@hocuspocus/server";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { makeCollabConfig } from "../collab-config.js";
import { loadYdoc } from "../ydoc.js";
import { pool } from "../db.js";

const TENANT = "tenant_dev";
const admin = postgres(process.env.DATABASE_ADMIN_URL!);
const rateValkey = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379", { lazyConnect: true });
let spaceId: string;
let pageId: string;

beforeAll(async () => {
  [{ id: spaceId }] = await admin<[{ id: string }]>`
    INSERT INTO spaces (tenant_id, name) VALUES (${TENANT}, 'cold-load-rejoin-space') RETURNING id`;
  [{ id: pageId }] = await admin<[{ id: string }]>`
    INSERT INTO pages (tenant_id, space_id, title) VALUES (${TENANT}, ${spaceId}, 'cold-load-rejoin') RETURNING id`;
});

const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); });

afterAll(async () => {
  await admin`DELETE FROM spaces WHERE id = ${spaceId}`;
  await admin.end();
  await pool.end();
});

async function until(what: string, ok: () => boolean, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!ok()) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

// Many short edits at scattered places, as a long editing session leaves behind. The stored state
// grows far past the size of the text.
function editAtLength(content: Y.Text) {
  let seed = 1;
  const next = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  content.doc!.transact(() => {
    content.insert(0, "Lorem ipsum dolor sit amet. ".repeat(500));
    for (let i = 0; i < 12_000; i++) {
      content.insert(next(content.length), "abcdef");
      if (i % 3 === 0) content.delete(next(content.length - 10), 5);
    }
  });
}

const textOf = (state: Uint8Array) => {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, state);
  return doc.getText("content").toString();
};

describe("a tab reconnecting to a cold-loaded page", () => {
  it("shows the text once", async () => {
    const server = new Hocuspocus({
      ...makeCollabConfig({ rateValkey }),
      onAuthenticate: async () => ({}),
      stopOnSignals: false,
      quiet: true,
      port: 0,
      address: "127.0.0.1",
      debounce: 20,
    });
    await server.listen();
    cleanup.push(() => server.destroy());

    const name = `t:${TENANT}:p:${pageId}`;
    const socket = new HocuspocusProviderWebsocket({ url: `ws://127.0.0.1:${server.address.port}` });
    const doc = new Y.Doc();
    const provider = new HocuspocusProvider({ websocketProvider: socket, name, document: doc, token: "x" });
    cleanup.push(() => { provider.destroy(); socket.destroy(); });
    await until("the tab syncs", () => provider.isSynced);
    // The tab does the editing itself, so it holds the same history as the stored state.
    editAtLength(doc.getText("content"));
    const text = doc.getText("content").toString();
    const first = server.documents.get(name);

    await until("the edits reach the server", () => first!.getText("content").toString() === text);
    socket.disconnect();
    await until("the server unloads the page", () => !server.documents.has(name));
    expect((await loadYdoc(TENANT, pageId))!.length, "a large stored state").toBeGreaterThan(128 * 1024);

    socket.connect();
    await until("the tab syncs again", () => server.documents.has(name) && provider.isSynced);
    // A round trip through the server, so both directions of the merge have landed.
    const probe = await server.openDirectConnection(name);
    let probing = true;
    const release = async () => { if (probing) { probing = false; await probe.disconnect(); } };
    cleanup.push(release);
    expect(probe.document, "the page was loaded again from storage").not.toBe(first);
    doc.getText("content").insert(0, "!");
    await until("the edit reaches the server", () => probe.document!.getText("content").toString().startsWith("!"));

    // Lengths first: a failure then reads as "twice as long" instead of a diff of the whole page.
    expect(probe.document!.getText("content").toString().length, "length on the server").toBe(text.length + 1);
    expect(probe.document!.getText("content").toString()).toBe(`!${text}`);
    expect(doc.getText("content").toString()).toBe(`!${text}`);
    await release();
    socket.disconnect();
    await until("the server unloads the page again", () => !server.documents.has(name));
    expect(textOf((await loadYdoc(TENANT, pageId))!)).toBe(`!${text}`);
  });
});
