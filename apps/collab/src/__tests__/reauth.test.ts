import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import * as Y from "yjs";
import IORedis from "ioredis";
import { Hocuspocus } from "@hocuspocus/server";
import { HocuspocusProvider } from "@hocuspocus/provider";
import { mintGuestToken, mintMemberCollabToken } from "@wikistead/auth";
import { fgaClient, makeFga, writeTuples, deleteTuples, deleteObjectTuples, type TupleInput } from "@wikistead/authz";
import { makeCollabConfig } from "../collab-config.js";
import { makeOnAuthenticate } from "../on-authenticate.js";
import { reauthorize } from "../authenticate.js";
import { makeReauthExtension, reauthorizeDocuments } from "../reauth.js";

const cfg = { secret: process.env.GUEST_TOKEN_SECRET!, ttlSeconds: 300 };
const TENANT = "tenant_dev";
const INTERVAL_MS = 250;
// Each case waits several passes on purpose (the unchanged case first, then the change).
vi.setConfig({ testTimeout: 15_000 });

const SPACE = "collab-reauth-space";
const OTHER_SPACE = "collab-reauth-other-space";
const MEMBER = "collab-reauth-member";

const rateValkey = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379", { lazyConnect: true });

// A page per case, so edits do not leak into the next one.
const pageTuples = (page: string, space = SPACE): TupleInput[] => [
  { user: `space:${space}`, relation: "space", object: `page:${page}` },
  { user: "user:*", relation: "published", object: `page:${page}` },
  { user: "share_link:*", relation: "published", object: `page:${page}` },
];
const BASE_TUPLES: TupleInput[] = [
  { user: `tenant:${TENANT}`, relation: "tenant", object: `space:${SPACE}` },
  { user: `tenant:${TENANT}`, relation: "tenant", object: `space:${OTHER_SPACE}` },
  { user: `user:${MEMBER}`, relation: "member", object: `tenant:${TENANT}` },
];
const PAGES = ["reauth-p-removed", "reauth-p-downgrade", "reauth-p-frozen", "reauth-p-link", "reauth-p-private", "reauth-p-moved", "reauth-p-outage"];

let server: Hocuspocus;
let port: number;
const created: Hocuspocus[] = [];

async function listen(h: Hocuspocus): Promise<number> {
  await h.listen(0);
  created.push(h);
  return (h.server!.httpServer.address() as { port: number }).port;
}

async function writeFresh(tuples: TupleInput[]): Promise<void> {
  for (const t of tuples) await deleteTuples(fgaClient, [t]).catch(() => {});
  await writeTuples(fgaClient, tuples);
}

beforeAll(async () => {
  await writeFresh(BASE_TUPLES);
  for (const p of PAGES) await writeFresh(pageTuples(p));
  const prev = process.env.COLLAB_REAUTH_INTERVAL_MS;
  process.env.COLLAB_REAUTH_INTERVAL_MS = String(INTERVAL_MS);
  try {
    server = new Hocuspocus({ quiet: true, stopOnSignals: false, ...makeCollabConfig({ rateValkey, extensions: [] }) });
  } finally {
    if (prev === undefined) delete process.env.COLLAB_REAUTH_INTERVAL_MS;
    else process.env.COLLAB_REAUTH_INTERVAL_MS = prev;
  }
  port = await listen(server);
});

afterAll(async () => {
  for (const h of created) await h.destroy().catch(() => {});
  for (const p of PAGES) await deleteObjectTuples(fgaClient, `page:${p}`).catch(() => {});
  for (const s of [SPACE, OTHER_SPACE]) await deleteObjectTuples(fgaClient, `space:${s}`).catch(() => {});
  await deleteTuples(fgaClient, [BASE_TUPLES[2]]).catch(() => {});
  rateValkey.disconnect();
});

async function until(predicate: () => boolean, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 25));
  }
  return predicate();
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Kind = "guest" | "member";
function conns(h: Hocuspocus, doc: string, kind: Kind) {
  return (h.documents.get(doc)?.getConnections() ?? []).filter(
    (c) => (c.context as { principal?: { kind?: string } } | undefined)?.principal?.kind === kind,
  );
}
const text = (h: Hocuspocus, doc: string) => h.documents.get(doc)?.getText("content").toString() ?? "";

interface Session { doc: Y.Doc; provider: HocuspocusProvider; close: () => void; refusals: string[] }

async function connect(p: number, token: string, documentName: string): Promise<Session> {
  const doc = new Y.Doc();
  const provider = new HocuspocusProvider({
    url: `ws://127.0.0.1:${p}`, name: documentName, token, document: doc,
    forceSyncInterval: false, preserveConnection: false,
  });
  let refused = false;
  const refusals: string[] = [];
  provider.on("authenticationFailed", ({ reason }: { reason: string }) => { refused = true; refusals.push(reason); });
  const ok = await until(() => provider.isSynced || refused, 8000);
  if (!ok) throw new Error(`client never synced to ${documentName}`);
  if (refused) throw new Error("forbidden: authentication failed");
  return { doc, provider, close: () => provider.destroy(), refusals };
}

async function writeLands(h: Hocuspocus, s: Session, doc: string, t: string): Promise<boolean> {
  s.doc.getText("content").insert(0, t);
  return until(() => text(h, doc).includes(t), 2500);
}

const docOf = (page: string) => `t:${TENANT}:p:${page}`;
const memberToken = () => mintMemberCollabToken(cfg, { tenantId: TENANT, sub: MEMBER, groups: [] });
const spaceGuestToken = (link: string) =>
  mintGuestToken(cfg, { tenantId: TENANT, shareLinkId: link, resource: { type: "space", id: SPACE }, capability: "edit" });

// Several passes run while access still holds, and nothing is closed.
async function survivesPasses(h: Hocuspocus, doc: string, kind: Kind): Promise<void> {
  await sleep(INTERVAL_MS * 4);
  expect(conns(h, doc, kind)).toHaveLength(1);
}

describe("re-authorization closes an open connection whose access changed", () => {
  it("a member removed from the space is disconnected", async () => {
    const DOC = docOf("reauth-p-removed");
    const grant = { user: `user:${MEMBER}`, relation: "editor_member", object: `space:${SPACE}` };
    await writeFresh([grant]);
    const s = await connect(port, await memberToken(), DOC);
    try {
      expect(await writeLands(server, s, DOC, "member-before")).toBe(true);
      await survivesPasses(server, DOC, "member");

      await deleteTuples(fgaClient, [grant]);
      expect(await until(() => conns(server, DOC, "member").length === 0, INTERVAL_MS * 8)).toBe(true);
      expect(await writeLands(server, s, DOC, "member-after")).toBe(false);
      // The reconnect is refused with the specific ACCESS_DENIED_REASON.
      expect(await until(() => s.refusals.includes("access_denied"), 3000)).toBe(true);
    } finally {
      s.close();
      await deleteTuples(fgaClient, [grant]).catch(() => {});
    }
  });

  it("a member whose edit dropped to view is disconnected", async () => {
    const DOC = docOf("reauth-p-downgrade");
    const edit = { user: `user:${MEMBER}`, relation: "editor_member", object: `space:${SPACE}` };
    const view = { user: `user:${MEMBER}`, relation: "viewer", object: `space:${SPACE}` };
    await writeFresh([edit]);
    const s = await connect(port, await memberToken(), DOC);
    try {
      expect(await writeLands(server, s, DOC, "editor-before")).toBe(true);
      await survivesPasses(server, DOC, "member");

      await writeFresh([view]);
      await deleteTuples(fgaClient, [edit]);
      // Not downgraded: the room is the draft. The reason lets the client say what happened.
      expect(await until(() => s.refusals.includes("access_denied"), INTERVAL_MS * 12)).toBe(true);
      expect(conns(server, DOC, "member")).toHaveLength(0);
      expect(await writeLands(server, s, DOC, "viewer-after")).toBe(false);
    } finally {
      s.close();
      await deleteTuples(fgaClient, [edit]).catch(() => {});
      await deleteTuples(fgaClient, [view]).catch(() => {});
    }
  });

  it("an editor is disconnected when the page is frozen", async () => {
    const DOC = docOf("reauth-p-frozen");
    const edit = { user: `user:${MEMBER}`, relation: "editor_member", object: `space:${SPACE}` };
    const freeze = ["user:*", "share_link:*"].map((user) => ({ user, relation: "frozen", object: "page:reauth-p-frozen" }));
    await writeFresh([edit]);
    const s = await connect(port, await memberToken(), DOC);
    try {
      await survivesPasses(server, DOC, "member");
      await writeTuples(fgaClient, freeze);
      expect(await until(() => s.refusals.includes("access_denied"), INTERVAL_MS * 12)).toBe(true);
      expect(conns(server, DOC, "member")).toHaveLength(0);
    } finally {
      s.close();
      await deleteTuples(fgaClient, [edit]).catch(() => {});
    }
  });

  it("a guest is disconnected when their link drops to view or is revoked", async () => {
    const DOC = docOf("reauth-p-link");
    const LINK = "reauth-link-downgrade";
    const edit = { user: `share_link:${LINK}`, relation: "editor", object: `space:${SPACE}` };
    const view = { user: `share_link:${LINK}`, relation: "viewer", object: `space:${SPACE}` };
    for (const after of [[view], []]) {
      await deleteTuples(fgaClient, [view]).catch(() => {});
      await writeFresh([edit]);
      const s = await connect(port, await spaceGuestToken(LINK), DOC);
      try {
        await survivesPasses(server, DOC, "guest");
        if (after.length) await writeTuples(fgaClient, after);
        await deleteTuples(fgaClient, [edit]);
        expect(await until(() => s.refusals.includes("access_denied"), INTERVAL_MS * 12)).toBe(true);
        expect(conns(server, DOC, "guest")).toHaveLength(0);
      } finally {
        s.close();
        for (const t of [edit, view]) await deleteTuples(fgaClient, [t]).catch(() => {});
      }
    }
  });

  it("a space-link guest is disconnected when the page is made private", async () => {
    const PAGE = "reauth-p-private";
    const DOC = docOf(PAGE);
    const LINK = "reauth-guest-private";
    const link = { user: `share_link:${LINK}`, relation: "editor", object: `space:${SPACE}` };
    // What setPagePrivate writes (routes/pages.ts PRIVATE_MARKERS).
    const markers = [
      { user: "user:*", relation: "private", object: `page:${PAGE}` },
      { user: "share_link:*", relation: "private", object: `page:${PAGE}` },
    ];
    await writeFresh([link]);
    const s = await connect(port, await spaceGuestToken(LINK), DOC);
    try {
      expect(await writeLands(server, s, DOC, "guest-before-private")).toBe(true);
      await survivesPasses(server, DOC, "guest");

      await writeFresh(markers);
      expect(await until(() => conns(server, DOC, "guest").length === 0, INTERVAL_MS * 8)).toBe(true);
      expect(await writeLands(server, s, DOC, "guest-after-private")).toBe(false);
      expect(await until(() => s.refusals.includes("access_denied"), 3000)).toBe(true);
    } finally {
      s.close();
      await deleteTuples(fgaClient, [link]).catch(() => {});
      for (const m of markers) await deleteTuples(fgaClient, [m]).catch(() => {});
    }
  });

  it("a space-link guest is disconnected when the page moves to another space", async () => {
    const PAGE = "reauth-p-moved";
    const DOC = docOf(PAGE);
    const LINK = "reauth-guest-moved";
    const link = { user: `share_link:${LINK}`, relation: "editor", object: `space:${SPACE}` };
    const inSpace = { user: `space:${SPACE}`, relation: "space", object: `page:${PAGE}` };
    const inOther = { user: `space:${OTHER_SPACE}`, relation: "space", object: `page:${PAGE}` };
    await writeFresh([link]);
    const s = await connect(port, await spaceGuestToken(LINK), DOC);
    try {
      expect(await writeLands(server, s, DOC, "guest-before-move")).toBe(true);
      await survivesPasses(server, DOC, "guest");

      await deleteTuples(fgaClient, [inSpace]);
      await writeFresh([inOther]);
      expect(await until(() => conns(server, DOC, "guest").length === 0, INTERVAL_MS * 8)).toBe(true);
      expect(await writeLands(server, s, DOC, "guest-after-move")).toBe(false);
    } finally {
      s.close();
      await deleteTuples(fgaClient, [link]).catch(() => {});
      await deleteTuples(fgaClient, [inOther]).catch(() => {});
      await writeFresh([inSpace]).catch(() => {});
    }
  });
});

describe("an FGA outage during re-authorization disconnects nobody", () => {
  // OpenFGA URL points at a closed port, so every check errors.
  function deadFga() {
    const prev = process.env.OPENFGA_API_URL;
    process.env.OPENFGA_API_URL = "http://127.0.0.1:1";
    try { return makeFga(); } finally {
      if (prev === undefined) delete process.env.OPENFGA_API_URL;
      else process.env.OPENFGA_API_URL = prev;
    }
  }

  it("keeps members and guests connected and writing through repeated failing passes", async () => {
    const dead = deadFga();
    const outage = new Hocuspocus({
      quiet: true,
      stopOnSignals: false,
      onAuthenticate: makeOnAuthenticate(rateValkey), // admission uses the real OpenFGA
      extensions: [
        makeReauthExtension({ intervalMs: INTERVAL_MS, verify: (c, ro, d, pass) => reauthorize(c, ro, d, { ...pass, fga: dead as never }) }),
      ],
    });
    const p = await listen(outage);
    const DOC = docOf("reauth-p-outage");
    const LINK = "reauth-guest-outage";
    const grant = { user: `user:${MEMBER}`, relation: "editor_member", object: `space:${SPACE}` };
    const link = { user: `share_link:${LINK}`, relation: "editor", object: `space:${SPACE}` };
    await writeFresh([grant, link]);
    const m = await connect(p, await memberToken(), DOC);
    const g = await connect(p, await spaceGuestToken(LINK), DOC);
    try {
      // The passes ran and failed.
      const pass = await reauthorizeDocuments(outage.documents as never, (c, ro, d, pass) => reauthorize(c, ro, d, { ...pass, fga: dead as never }));
      expect(pass.checks).toBe(2);
      expect(pass.errors).toBe(2);
      expect(pass.closed + pass.downgraded).toBe(0);

      await sleep(INTERVAL_MS * 8);
      expect(conns(outage, DOC, "member")).toHaveLength(1);
      expect(conns(outage, DOC, "guest")).toHaveLength(1);
      expect(conns(outage, DOC, "member")[0].readOnly).toBe(false);
      expect(await writeLands(outage, m, DOC, "member-writes-through-outage")).toBe(true);
      expect(await writeLands(outage, g, DOC, "guest-writes-through-outage")).toBe(true);
    } finally {
      m.close(); g.close();
      await deleteTuples(fgaClient, [grant]).catch(() => {});
      await deleteTuples(fgaClient, [link]).catch(() => {});
    }
  }, 30000);
});
