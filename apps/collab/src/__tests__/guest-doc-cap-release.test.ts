// `DirectConnection.disconnect()` never fires `onDisconnect`, hence a listening server and real providers.
import { describe, it, expect, beforeAll, afterAll, afterEach } from "vitest";
import * as Y from "yjs";
import IORedis from "ioredis";
import { Hocuspocus } from "@hocuspocus/server";
import { HocuspocusProvider, HocuspocusProviderWebsocket } from "@hocuspocus/provider";
import { mintGuestToken, mintMemberCollabToken } from "@wikistead/auth";
import { fgaClient, writeTuples, deleteTuples, deleteObjectTuples } from "@wikistead/authz";
import { makeCollabConfig } from "../collab-config.js";

const cfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
const rateValkey = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379", { lazyConnect: true });

const SPACE = "guest-doc-cap-release-space";
const PAGE_SHARED_ROOM = "gdcr-shared-room";
const PAGE_SOLO_ROOM = "gdcr-solo-room";
const PAGE_MUX_A = "gdcr-mux-a";
const PAGE_MUX_B = "gdcr-mux-b";
const PAGE_LOAD_FAIL = "gdcr-load-fail";
const PAGE_NONCREATOR = "gdcr-noncreator";
// Every page a test connects to, including throwaway probe rooms, needs its own page#space tuple.
const PAGE_SHARED_ROOM_BLOCKED = "gdcr-shared-room-blocked";
const PAGE_SOLO_ROOM_FOLLOWUP = "gdcr-solo-room-followup";
const PAGE_NONCREATOR_BLOCKED = "gdcr-noncreator-blocked";
const PAGE_MUX_BLOCKED = "gdcr-mux-blocked";
const PAGE_MUX_FOLLOWUP_A = "gdcr-mux-followup-a";
const PAGE_MUX_FOLLOWUP_B = "gdcr-mux-followup-b";
const PAGE_LOAD_FAIL_FOLLOWUP = "gdcr-load-fail-followup";
const PAGES = [
  PAGE_SHARED_ROOM, PAGE_SOLO_ROOM, PAGE_MUX_A, PAGE_MUX_B, PAGE_LOAD_FAIL, PAGE_NONCREATOR,
  PAGE_SHARED_ROOM_BLOCKED, PAGE_SOLO_ROOM_FOLLOWUP, PAGE_NONCREATOR_BLOCKED, PAGE_MUX_BLOCKED,
  PAGE_MUX_FOLLOWUP_A, PAGE_MUX_FOLLOWUP_B, PAGE_LOAD_FAIL_FOLLOWUP,
];
const EDIT_LINK = "gdcr-edit-link";
const MEMBER = "gdcr-member";

const SUITE_TUPLES = [
  { user: "tenant:tenant_dev", relation: "tenant", object: `space:${SPACE}` },
  // isTenantMember() checks the tenant `member` tuple directly, and a space `manager` grant does not imply it.
  { user: `user:${MEMBER}`, relation: "member", object: "tenant:tenant_dev" },
  { user: `user:${MEMBER}`, relation: "manager", object: `space:${SPACE}` },
  { user: `share_link:${EDIT_LINK}`, relation: "editor", object: `space:${SPACE}` },
  ...PAGES.flatMap((p) => [
    { user: `space:${SPACE}`, relation: "space", object: `page:${p}` },
    { user: "user:*", relation: "published", object: `page:${p}` },
    { user: "share_link:*", relation: "published", object: `page:${p}` },
  ]),
];

const doc = (page: string) => `t:tenant_dev:p:${page}`;
// The share link is an editor on the space. Each page inherits it through its `space` tuple.
const guestToken = (_page: string) =>
  mintGuestToken(cfg, { tenantId: "tenant_dev", shareLinkId: EDIT_LINK, resource: { type: "space", id: SPACE }, capability: "edit" });
const memberToken = () => mintMemberCollabToken(cfg, { tenantId: "tenant_dev", sub: MEMBER, groups: [] });

async function until(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return predicate();
}

/** Connect a real client and wait for sync or an authentication refusal. The load-failure test
 * passes a shorter timeout because its rooms never sync. */
async function connect(url: string, token: string, documentName: string, timeoutMs = 8000): Promise<{ doc: Y.Doc; provider: HocuspocusProvider }> {
  const ydoc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url, name: documentName, token, document: ydoc,
    forceSyncInterval: false, preserveConnection: false,
  });
  let refused: string | undefined;
  provider.on("authenticationFailed", (e: { reason?: string }) => { refused = e?.reason ?? "refused"; });
  const ok = await until(() => provider.isSynced || refused !== undefined, timeoutMs);
  if (!ok) { provider.destroy(); throw new Error(`client never synced to ${documentName}`); }
  if (refused !== undefined) { provider.destroy(); throw Object.assign(new Error(`forbidden: ${refused}`), { reason: refused }); }
  return { doc: ydoc, provider };
}

const originalGuestCap = process.env.TENANT_GUEST_MAX_OPEN_DOCS;
const originalCap = process.env.TENANT_MAX_OPEN_DOCS;

describe("guest sub-cap release over a real WebSocket", () => {
  let server: Hocuspocus;
  let port: number;

  beforeAll(async () => {
    for (const t of SUITE_TUPLES) await deleteTuples(fgaClient, [t]).catch(() => {});
    await writeTuples(fgaClient, SUITE_TUPLES);

    process.env.TENANT_GUEST_MAX_OPEN_DOCS = "1";
    delete process.env.TENANT_MAX_OPEN_DOCS; // isolate the guest sub-cap
    server = new Hocuspocus({
      quiet: true,
      stopOnSignals: false,
      // `extensions: []` replaces only Database/Redis. makeCollabConfig always adds the cap extension
      // and the real onAuthenticate.
      ...makeCollabConfig({ rateValkey, extensions: [] }),
    });
    await server.listen(0);
    port = (server.server!.httpServer.address() as { port: number }).port;
  }, 30_000);

  afterAll(async () => {
    if (originalGuestCap === undefined) delete process.env.TENANT_GUEST_MAX_OPEN_DOCS;
    else process.env.TENANT_GUEST_MAX_OPEN_DOCS = originalGuestCap;
    if (originalCap === undefined) delete process.env.TENANT_MAX_OPEN_DOCS;
    else process.env.TENANT_MAX_OPEN_DOCS = originalCap;
    await server?.destroy().catch(() => {});
    await deleteObjectTuples(fgaClient, `space:${SPACE}`).catch(() => {});
    for (const p of PAGES) await deleteObjectTuples(fgaClient, `page:${p}`).catch(() => {});
    rateValkey.disconnect();
  }, 30_000);

  const cleanups: Array<() => void> = [];
  afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

  // The guest creates a room, a member joins it, the guest leaves. The guest slot must free while
  // the room stays resident under the member.
  it("releases the creator's own slot while a second connection keeps the room resident", async () => {
    const url = `ws://127.0.0.1:${port}`;
    const guest = await connect(url, await guestToken(PAGE_SHARED_ROOM), doc(PAGE_SHARED_ROOM));
    const member = await connect(url, await memberToken(), doc(PAGE_SHARED_ROOM)); // joining takes no new slot
    cleanups.push(() => member.provider.destroy());

    // guest sub-cap (1) is exhausted
    await expect(connect(url, await guestToken(PAGE_SOLO_ROOM), doc("gdcr-shared-room-blocked"))).rejects.toMatchObject({
      reason: "tenant_guest_open_document_limit",
    });

    guest.provider.destroy(); // the creator disconnects
    let admitted: { doc: Y.Doc; provider: HocuspocusProvider } | null = null;
    await until(() => {
      return server.documents.has(doc(PAGE_SHARED_ROOM));
    }, 2000);
    // onDisconnect completion cannot be awaited, so retry admission until the release lands
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !admitted) {
      try {
        admitted = await connect(url, await guestToken(PAGE_SOLO_ROOM), doc(PAGE_SOLO_ROOM));
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    expect(admitted, "new guest room admitted once the slot is released").not.toBeNull();
    expect(server.documents.has(doc(PAGE_SHARED_ROOM)), "P must still be resident under the member connection").toBe(true);
    admitted!.provider.destroy();
  }, 20_000);

  it("releases the slot once when a lone guest leaves and the room unloads", async () => {
    const url = `ws://127.0.0.1:${port}`;
    const guest = await connect(url, await guestToken(PAGE_SOLO_ROOM), doc(PAGE_SOLO_ROOM));
    guest.provider.destroy();
    await until(() => !server.documents.has(doc(PAGE_SOLO_ROOM)), 3000); // full unload
    let admitted: { doc: Y.Doc; provider: HocuspocusProvider } | null = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && !admitted) {
      try { admitted = await connect(url, await guestToken(PAGE_SHARED_ROOM), doc("gdcr-solo-room-followup")); }
      catch { await new Promise((r) => setTimeout(r, 50)); }
    }
    expect(admitted).not.toBeNull();
    admitted!.provider.destroy();
  }, 20_000);

  // Exercises `matchSocketId`: only the creator's own disconnect may release the slot.
  it("keeps the creator's slot when a non-creator disconnects", async () => {
    const url = `ws://127.0.0.1:${port}`;
    const guest = await connect(url, await guestToken(PAGE_NONCREATOR), doc(PAGE_NONCREATOR));
    cleanups.push(() => guest.provider.destroy());
    const member = await connect(url, await memberToken(), doc(PAGE_NONCREATOR));

    member.provider.destroy(); // the guest creator stays connected
    // give a wrong release time to happen
    await new Promise((r) => setTimeout(r, 300));

    await expect(connect(url, await guestToken(PAGE_SOLO_ROOM), doc("gdcr-noncreator-blocked"))).rejects.toMatchObject({
      reason: "tenant_guest_open_document_limit",
    });
    expect(server.documents.has(doc(PAGE_NONCREATOR)), "the room stays resident under its creator").toBe(true);
  }, 20_000);

  // A socketId-only key would collapse two multiplexed rooms into one slot.
  it("releases both reservations of one socket that multiplexes two rooms", async () => {
    // Needs its own server with a guest cap of 2 so both rooms can be admitted.
    process.env.TENANT_GUEST_MAX_OPEN_DOCS = "2";
    delete process.env.TENANT_MAX_OPEN_DOCS;
    const muxServer = new Hocuspocus({
      quiet: true,
      stopOnSignals: false,
      ...makeCollabConfig({ rateValkey, extensions: [] }),
    });
    await muxServer.listen(0);
    const muxPort = (muxServer.server!.httpServer.address() as { port: number }).port;
    const url = `ws://127.0.0.1:${muxPort}`;
    const ws = new HocuspocusProviderWebsocket({ url });
    const docA = new Y.Doc();
    const docB = new Y.Doc();
    const providerA = new HocuspocusProvider({
      websocketProvider: ws, name: doc(PAGE_MUX_A), token: await guestToken(PAGE_MUX_A), document: docA,
      forceSyncInterval: false, preserveConnection: false,
    });
    const providerB = new HocuspocusProvider({
      websocketProvider: ws, name: doc(PAGE_MUX_B), token: await guestToken(PAGE_MUX_B), document: docB,
      forceSyncInterval: false, preserveConnection: false,
    });
    try {
      const bothSynced = await until(() => providerA.isSynced && providerB.isSynced, 8000);
      expect(bothSynced, "both multiplexed rooms are admitted").toBe(true);

      // a third room is refused while both are open
      await expect(connect(url, await guestToken(PAGE_SOLO_ROOM), doc(PAGE_MUX_BLOCKED))).rejects.toMatchObject({
        reason: "tenant_guest_open_document_limit",
      });

      ws.disconnect(); // closes both multiplexed connections
      ws.destroy();

      // Hold A open while connecting B, so a leaked slot among the two original ones shows.
      let admittedBoth = false;
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !admittedBoth) {
        const a = await connect(url, await guestToken(PAGE_MUX_A), doc(PAGE_MUX_FOLLOWUP_A)).catch(() => null);
        if (!a) { await new Promise((r) => setTimeout(r, 50)); continue; }
        const b = await connect(url, await guestToken(PAGE_MUX_B), doc(PAGE_MUX_FOLLOWUP_B)).catch(() => null);
        if (b) {
          admittedBoth = true;
          b.provider.destroy();
        }
        a.provider.destroy(); // always release the probe so the retry can continue
        if (!admittedBoth) await new Promise((r) => setTimeout(r, 50));
      }
      expect(admittedBoth, "both slots are free at the same time").toBe(true);
    } finally {
      await muxServer.destroy().catch(() => {});
    }
  }, 20_000);

  // No Connection is built when onLoadDocument throws, so onDisconnect never fires and only the
  // afterUnloadDocument sweep can release the slot. Uses its own server with a failing extension.
  it("releases the guest slot through the unload sweep when the load fails", async () => {
    process.env.TENANT_GUEST_MAX_OPEN_DOCS = "1";
    delete process.env.TENANT_MAX_OPEN_DOCS;
    const failingServer = new Hocuspocus({
      quiet: true,
      stopOnSignals: false,
      ...makeCollabConfig({
        rateValkey,
        extensions: [{ onLoadDocument: async () => { throw new Error("forced load failure"); } }],
      }),
    });
    await failingServer.listen(0);
    const failPort = (failingServer.server!.httpServer.address() as { port: number }).port;
    const url = `ws://127.0.0.1:${failPort}`;
    try {
      // Every connect fails here. A cap refusal carries reason 'tenant_guest_open_document_limit';
      // a load failure times out with no reason. A leaked slot would turn the second into a refusal.
      let firstErr: unknown;
      try { await connect(url, await guestToken(PAGE_LOAD_FAIL), doc(PAGE_LOAD_FAIL), 2500); }
      catch (e) { firstErr = e; }
      expect((firstErr as { reason?: string } | undefined)?.reason, "the first room fails to load, not on the cap").not.toBe("tenant_guest_open_document_limit");

      // let the afterUnloadDocument sweep run
      await new Promise((r) => setTimeout(r, 300));

      let secondErr: unknown;
      try { await connect(url, await guestToken(PAGE_SOLO_ROOM), doc(PAGE_LOAD_FAIL_FOLLOWUP), 2500); }
      catch (e) { secondErr = e; }
      expect(secondErr, "the second room also fails to load").toBeDefined();
      expect(
        (secondErr as { reason?: string }).reason,
        "the second room is not refused by the guest cap",
      ).not.toBe("tenant_guest_open_document_limit");
    } finally {
      await failingServer.destroy().catch(() => {});
    }
  }, 20_000);
});
