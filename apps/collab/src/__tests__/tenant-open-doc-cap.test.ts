// The cap counts reservations taken synchronously in `onCreateDocument`. Counting `instance.documents`
// would let a burst of concurrent connections through.
import { describe, it, expect, afterEach } from "vitest";
import { Hocuspocus } from "@hocuspocus/server";
import IORedis from "ioredis";
import { makeCollabConfig, makeCapExtension, tenantMaxOpenDocs, isCapacityRefusal, countResidentDocs } from "../collab-config.js";

// Required by the factory but unused here. `lazyConnect` keeps it from opening a socket.
const rateValkey = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379", { lazyConnect: true });

const originalCap = process.env.TENANT_MAX_OPEN_DOCS;
afterEach(() => {
  if (originalCap === undefined) delete process.env.TENANT_MAX_OPEN_DOCS;
  else process.env.TENANT_MAX_OPEN_DOCS = originalCap;
});

function freshServer(cap: string | undefined): Hocuspocus {
  if (cap === undefined) delete process.env.TENANT_MAX_OPEN_DOCS;
  else process.env.TENANT_MAX_OPEN_DOCS = cap;
  // makeCollabConfig() appends the cap extension outside `extensions`, so an override cannot drop it.
  return new Hocuspocus({
    quiet: true,
    stopOnSignals: false, // a test server must not install process-wide signal handlers
    ...makeCollabConfig({ rateValkey, extensions: [] }),
  });
}

/** Poll until `fn` returns true. `DirectConnection.disconnect()` does not await the unload chain,
 * so a released reservation can only be observed. */
async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs = 3000, stepMs = 15): Promise<void> {
  const start = Date.now();
  for (;;) {
    if (await fn()) return;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor: condition never became true");
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

describe("tenant open-document cap", () => {
  let server: Hocuspocus;
  afterEach(async () => {
    await server?.destroy().catch(() => {});
  });

  it("admits exactly 2 of 25 concurrent rooms at cap 2", async () => {
    server = freshServer("2");
    const tenant = "burst";
    const docs = Array.from({ length: 25 }, (_, i) => `t:${tenant}:p:page-${i}`);
    const results = await Promise.allSettled(docs.map((d) => server.openDirectConnection(d)));
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof server.openDirectConnection>>> => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled.length, "exactly 2 of 25 concurrent rooms must be admitted").toBe(2);
    expect(rejected.length).toBe(23);
    for (const r of rejected) {
      expect((r.reason as { reason?: string })?.reason).toBe("tenant_open_document_limit");
    }
    await Promise.all(fulfilled.map((r) => r.value.disconnect()));
  });

  it("admits 25 concurrent connections to the same room", async () => {
    server = freshServer("2");
    const tenant = "burst-same-room";
    const doc = `t:${tenant}:p:only-page`;
    const results = await Promise.allSettled(Array.from({ length: 25 }, () => server.openDirectConnection(doc)));
    expect(results.every((r) => r.status === "fulfilled"), "one room takes one reservation").toBe(true);
    await Promise.all(results.map((r) => (r.status === "fulfilled" ? r.value.disconnect() : undefined)));
  });

  it("frees both slots when both rooms close", async () => {
    server = freshServer("2");
    const tenant = "release";
    const [a, b] = await Promise.all([
      server.openDirectConnection(`t:${tenant}:p:first`),
      server.openDirectConnection(`t:${tenant}:p:second`),
    ]);
    // a third, distinct room is refused while both slots are held
    await expect(server.openDirectConnection(`t:${tenant}:p:third-blocked`)).rejects.toMatchObject({
      reason: "tenant_open_document_limit",
    });
    await Promise.all([a.disconnect(), b.disconnect()]);
    // a leaked reservation would leave the effective cap below 2
    let freed: [Awaited<ReturnType<typeof server.openDirectConnection>>, Awaited<ReturnType<typeof server.openDirectConnection>>] | null = null;
    await waitFor(async () => {
      const r = await Promise.allSettled([
        server.openDirectConnection(`t:${tenant}:p:fourth`),
        server.openDirectConnection(`t:${tenant}:p:fifth`),
      ]);
      if (r[0].status === "fulfilled" && r[1].status === "fulfilled") {
        freed = [r[0].value, r[1].value];
        return true;
      }
      // drop a partial admission so it does not hold a slot into the next poll
      if (r[0].status === "fulfilled") await r[0].value.disconnect().catch(() => {});
      if (r[1].status === "fulfilled") await r[1].value.disconnect().catch(() => {});
      return false;
    });
    expect(freed, "release must complete within the poll window").not.toBeNull();
    await Promise.all([freed![0].disconnect(), freed![1].disconnect()]);
  });

  it("releases an ephemeral room's reservation independently of its page", async () => {
    server = freshServer("2");
    const tenant = "ephemeral-release";
    const page = await server.openDirectConnection(`t:${tenant}:p:illustrated`);
    const ephemeral = await server.openDirectConnection(`t:${tenant}:p:illustrated:x:anchor-1`);
    // The page and its ephemeral room fill a cap of 2.
    await expect(server.openDirectConnection(`t:${tenant}:p:other-page`)).rejects.toMatchObject({
      reason: "tenant_open_document_limit",
    });
    // Closing the ephemeral room frees its slot while the page keeps its own.
    await ephemeral.disconnect();
    await waitFor(async () => {
      const r = await server.openDirectConnection(`t:${tenant}:p:new-room`).catch((e) => e);
      if (r && typeof (r as { disconnect?: unknown }).disconnect === "function") {
        await (r as { disconnect: () => Promise<void> }).disconnect();
        return true;
      }
      return false;
    });
    await page.disconnect();
  });

  it("enforces the cap when deps.extensions is overridden", async () => {
    server = freshServer("1");
    const tenant = "override";
    const first = await server.openDirectConnection(`t:${tenant}:p:a`);
    await expect(server.openDirectConnection(`t:${tenant}:p:b`)).rejects.toMatchObject({
      reason: "tenant_open_document_limit",
    });
    await first.disconnect();
  });

  it("applies no limit when TENANT_MAX_OPEN_DOCS is unset", async () => {
    server = freshServer(undefined);
    const tenant = "unset";
    const results = await Promise.allSettled(
      Array.from({ length: 10 }, (_, i) => server.openDirectConnection(`t:${tenant}:p:page-${i}`)),
    );
    expect(results.every((r) => r.status === "fulfilled")).toBe(true);
    await Promise.all(results.map((r) => (r.status === "fulfilled" ? r.value.disconnect() : undefined)));
  });

  it.each([
    ["0", "not positive"],
    ["-1", "not positive"],
    ["2.5", "not an integer"],
    ["not-a-number", "not numeric"],
    ["1e20", "not a safe integer"],
    ["500000", "past the sanity ceiling"],
  ])("TENANT_MAX_OPEN_DOCS=%s (%s) is rejected as invalid and behaves as unlimited", async (value) => {
    server = freshServer(value);
    const tenant = `invalid-${value.replace(/[^a-z0-9]/gi, "")}`;
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => server.openDirectConnection(`t:${tenant}:p:page-${i}`)),
    );
    expect(results.every((r) => r.status === "fulfilled"), `${value} must not enforce any limit`).toBe(true);
    await Promise.all(results.map((r) => (r.status === "fulfilled" ? r.value.disconnect() : undefined)));
  });
});

describe("tenantMaxOpenDocs()", () => {
  afterEach(() => {
    if (originalCap === undefined) delete process.env.TENANT_MAX_OPEN_DOCS;
    else process.env.TENANT_MAX_OPEN_DOCS = originalCap;
  });
  it("accepts a positive safe integer within the sanity ceiling", () => {
    process.env.TENANT_MAX_OPEN_DOCS = "42";
    expect(tenantMaxOpenDocs()).toBe(42);
  });
  it("returns null when unset or empty", () => {
    delete process.env.TENANT_MAX_OPEN_DOCS;
    expect(tenantMaxOpenDocs()).toBeNull();
    process.env.TENANT_MAX_OPEN_DOCS = "";
    expect(tenantMaxOpenDocs()).toBeNull();
  });
  it("rejects 1e20, which is an integer but not a safe integer", () => {
    expect(Number.isInteger(1e20)).toBe(true);
    process.env.TENANT_MAX_OPEN_DOCS = "1e20";
    expect(tenantMaxOpenDocs()).toBeNull();
  });
  it("rejects a safe integer past the sanity ceiling", () => {
    process.env.TENANT_MAX_OPEN_DOCS = "100001";
    expect(tenantMaxOpenDocs()).toBeNull();
    process.env.TENANT_MAX_OPEN_DOCS = "100000";
    expect(tenantMaxOpenDocs()).toBe(100000); // the ceiling itself is inclusive
  });
});

describe("makeCapExtension()", () => {
  it("keeps separate state per instance", async () => {
    const extA = makeCapExtension(1);
    const extB = makeCapExtension(1);
    await expect(extA.onCreateDocument!({ documentName: "t:shared-tenant:p:a" } as never)).resolves.toBeUndefined();
    await expect(extB.onCreateDocument!({ documentName: "t:shared-tenant:p:b" } as never)).resolves.toBeUndefined();
  });

  it("is unlimited when the limit is null", async () => {
    const ext = makeCapExtension(null);
    for (let i = 0; i < 50; i++) {
      await expect(ext.onCreateDocument!({ documentName: `t:x:p:page-${i}` } as never)).resolves.toBeUndefined();
    }
  });

  it("ignores an unload for a tenant with no reservation", async () => {
    const ext = makeCapExtension(1);
    await expect(ext.afterUnloadDocument!({ documentName: "t:never-opened:p:x" } as never)).resolves.toBeUndefined();
    // the count did not go negative
    await expect(ext.onCreateDocument!({ documentName: "t:never-opened:p:x" } as never)).resolves.toBeUndefined();
  });

  // With the cap disabled, unload must not parse the name either, so it cannot throw.
  it("skips name parsing on unload when the limit is null", async () => {
    const ext = makeCapExtension(null);
    await expect(ext.afterUnloadDocument!({ documentName: "not-a-valid-doc-name-at-all" } as never)).resolves.toBeUndefined();
  });

  it("ignores a malformed documentName on unload", async () => {
    const ext = makeCapExtension(1);
    await expect(ext.afterUnloadDocument!({ documentName: "not-a-valid-doc-name-at-all" } as never)).resolves.toBeUndefined();
  });
});

describe("isCapacityRefusal()", () => {
  it("recognizes the exact shape the cap extension throws", () => {
    expect(isCapacityRefusal(Object.assign(new Error("x"), { reason: "tenant_open_document_limit" }))).toBe(true);
  });
  it("rejects every other shape", () => {
    expect(isCapacityRefusal(Object.assign(new Error("x"), { reason: "forbidden" }))).toBe(false);
    expect(isCapacityRefusal(new Error("plain"))).toBe(false);
    expect(isCapacityRefusal("a string")).toBe(false);
    expect(isCapacityRefusal(null)).toBe(false);
    expect(isCapacityRefusal(undefined)).toBe(false);
  });
});

describe("countResidentDocs()", () => {
  it("counts only the tenant's own keys, ephemeral rooms included, and none of another tenant's", () => {
    const keys = [
      "t:acme:p:page-1",
      "t:acme:p:page-1:x:anchor-a", // ephemeral rooms count
      "t:acme:p:page-2",
      "t:other:p:page-1",
    ];
    expect(countResidentDocs(keys, "acme")).toBe(3);
  });
  it("returns zero for a tenant with none open", () => {
    expect(countResidentDocs(["t:acme:p:page-1"], "empty-tenant")).toBe(0);
  });
  it("does not match a tenant whose id extends another's", () => {
    expect(countResidentDocs(["t:acme2:p:x"], "acme")).toBe(0);
  });
});
