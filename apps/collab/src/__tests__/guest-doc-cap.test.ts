// Direct connections only. Release on disconnect needs a real WebSocket (guest-doc-cap-release.test.ts).
import { describe, it, expect, afterEach } from "vitest";
import { Hocuspocus } from "@hocuspocus/server";
import IORedis from "ioredis";
import { makeCollabConfig, makeCapExtension, tenantGuestMaxOpenDocs, isCapacityRefusal } from "../collab-config.js";

const rateValkey = new IORedis(process.env.VALKEY_URL ?? "redis://localhost:6379", { lazyConnect: true });

const originalCap = process.env.TENANT_MAX_OPEN_DOCS;
const originalGuestCap = process.env.TENANT_GUEST_MAX_OPEN_DOCS;
afterEach(() => {
  if (originalCap === undefined) delete process.env.TENANT_MAX_OPEN_DOCS;
  else process.env.TENANT_MAX_OPEN_DOCS = originalCap;
  if (originalGuestCap === undefined) delete process.env.TENANT_GUEST_MAX_OPEN_DOCS;
  else process.env.TENANT_GUEST_MAX_OPEN_DOCS = originalGuestCap;
});

function freshServer(cap: string | undefined, guestCap: string | undefined): Hocuspocus {
  if (cap === undefined) delete process.env.TENANT_MAX_OPEN_DOCS;
  else process.env.TENANT_MAX_OPEN_DOCS = cap;
  if (guestCap === undefined) delete process.env.TENANT_GUEST_MAX_OPEN_DOCS;
  else process.env.TENANT_GUEST_MAX_OPEN_DOCS = guestCap;
  return new Hocuspocus({
    quiet: true,
    stopOnSignals: false,
    ...makeCollabConfig({ rateValkey, extensions: [] }),
  });
}

const guestCtx = { principal: { kind: "guest" } };
const memberCtx = { principal: { kind: "member" } };

describe("the guest open-document sub-cap", () => {
  let server: Hocuspocus;
  afterEach(async () => {
    await server?.destroy().catch(() => {});
  });

  it("refuses a guest at the guest cap even when the tenant-wide cap has room", async () => {
    server = freshServer("100", "1");
    const tenant = "guest-cap";
    const first = await server.openDirectConnection(`t:${tenant}:p:g1`, guestCtx as never);
    await expect(server.openDirectConnection(`t:${tenant}:p:g2`, guestCtx as never)).rejects.toMatchObject({
      reason: "tenant_guest_open_document_limit",
    });
    await first.disconnect();
  });

  it("admits a member when the guest cap is exhausted", async () => {
    server = freshServer("100", "1");
    const tenant = "guest-cap-member";
    const guest = await server.openDirectConnection(`t:${tenant}:p:g1`, guestCtx as never);
    const member = await server.openDirectConnection(`t:${tenant}:p:m1`, memberCtx as never);
    await Promise.all([guest.disconnect(), member.disconnect()]);
  });

  // A concurrent burst of guests must not exceed the guest cap.
  it("admits exactly 2 of 25 concurrent guest rooms with guest cap 2 and no tenant cap", async () => {
    server = freshServer(undefined, "2");
    const tenant = "guest-burst";
    const docs = Array.from({ length: 25 }, (_, i) => `t:${tenant}:p:page-${i}`);
    const results = await Promise.allSettled(docs.map((d) => server.openDirectConnection(d, guestCtx as never)));
    const fulfilled = results.filter((r): r is PromiseFulfilledResult<Awaited<ReturnType<typeof server.openDirectConnection>>> => r.status === "fulfilled");
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === "rejected");
    expect(fulfilled.length, "exactly 2 of 25 concurrent guest rooms must be admitted").toBe(2);
    expect(rejected.length).toBe(23);
    for (const r of rejected) expect((r.reason as { reason?: string })?.reason).toBe("tenant_guest_open_document_limit");
    await Promise.all(fulfilled.map((r) => r.value.disconnect()));
  });

  // MCP opens rooms with no context (as index.ts does), and they count toward the tenant cap only.
  it("never applies the guest cap to an MCP room without context", async () => {
    server = freshServer("100", "1");
    const tenant = "mcp-guest";
    const guest = await server.openDirectConnection(`t:${tenant}:p:g1`, guestCtx as never);
    const mcp = await server.openDirectConnection(`t:${tenant}:p:mcp1`);
    await Promise.all([guest.disconnect(), mcp.disconnect()]);
  });

  it.each([
    ["0", "not positive"],
    ["-1", "not positive"],
    ["2.5", "not an integer"],
    ["not-a-number", "not numeric"],
    ["1e20", "exceeds Number.isSafeInteger"],
    ["500000", "safe integer but past the sanity ceiling"],
  ])("treats TENANT_GUEST_MAX_OPEN_DOCS=%s (%s) as invalid and unlimited", async (value) => {
    server = freshServer(undefined, value);
    const tenant = `invalid-guest-${value.replace(/[^a-z0-9]/gi, "")}`;
    const results = await Promise.allSettled(
      Array.from({ length: 5 }, (_, i) => server.openDirectConnection(`t:${tenant}:p:page-${i}`, guestCtx as never)),
    );
    expect(results.every((r) => r.status === "fulfilled"), `${value} must not enforce any guest limit`).toBe(true);
    await Promise.all(results.map((r) => (r.status === "fulfilled" ? r.value.disconnect() : undefined)));
  });
});

describe("tenantGuestMaxOpenDocs()", () => {
  afterEach(() => {
    if (originalGuestCap === undefined) delete process.env.TENANT_GUEST_MAX_OPEN_DOCS;
    else process.env.TENANT_GUEST_MAX_OPEN_DOCS = originalGuestCap;
  });
  it("accepts a positive safe integer within the sanity ceiling", () => {
    process.env.TENANT_GUEST_MAX_OPEN_DOCS = "3";
    expect(tenantGuestMaxOpenDocs()).toBe(3);
  });
  it("unset or empty → null (no guest sub-cap)", () => {
    delete process.env.TENANT_GUEST_MAX_OPEN_DOCS;
    expect(tenantGuestMaxOpenDocs()).toBeNull();
    process.env.TENANT_GUEST_MAX_OPEN_DOCS = "";
    expect(tenantGuestMaxOpenDocs()).toBeNull();
  });
});

describe("makeCapExtension(limit, guestLimit)", () => {
  it("warns but does not throw when guestLimit >= limit", () => {
    const warn = console.warn;
    const calls: string[] = [];
    console.warn = (...args: unknown[]) => { calls.push(String(args[0])); };
    try {
      expect(() => makeCapExtension(2, 2)).not.toThrow();
      expect(() => makeCapExtension(2, 5)).not.toThrow();
      expect(calls.some((c) => c.includes("can never bind"))).toBe(true);
    } finally {
      console.warn = warn;
    }
  });

  it("does not warn when guestLimit < limit", () => {
    const warn = console.warn;
    const calls: string[] = [];
    console.warn = (...args: unknown[]) => { calls.push(String(args[0])); };
    try {
      makeCapExtension(10, 2);
      expect(calls.some((c) => c.includes("can never bind"))).toBe(false);
    } finally {
      console.warn = warn;
    }
  });
});

describe("isCapacityRefusal()", () => {
  it("recognizes both the tenant-wide and guest cap refusals", () => {
    expect(isCapacityRefusal(Object.assign(new Error("x"), { reason: "tenant_open_document_limit" }))).toBe(true);
    expect(isCapacityRefusal(Object.assign(new Error("x"), { reason: "tenant_guest_open_document_limit" }))).toBe(true);
  });
  it("rejects every other shape", () => {
    expect(isCapacityRefusal(Object.assign(new Error("x"), { reason: "forbidden" }))).toBe(false);
    expect(isCapacityRefusal(new Error("plain"))).toBe(false);
    expect(isCapacityRefusal(null)).toBe(false);
  });
});
