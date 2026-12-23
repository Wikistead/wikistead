import { describe, it, expect, vi, afterEach } from "vitest";
import { reauthorizeDocuments, reauthIntervalMs, DEFAULT_REAUTH_INTERVAL_MS, type Verify } from "../reauth.js";

const conn = (principal: unknown, readOnly = false) => {
  const c = { context: { principal }, readOnly, closed: false, close: () => { c.closed = true; } };
  return c;
};
const docs = (entries: Record<string, ReturnType<typeof conn>[]>) =>
  new Map(Object.entries(entries).map(([n, cs]) => [n, { getConnections: () => cs }]));
const guest = (link: string, ro = false) => conn({ kind: "guest", tenantId: "T", shareLinkId: link }, ro);
const member = (id: string, ro = false) => conn({ kind: "member", tenantId: "T", userId: id, groups: [] }, ro);

afterEach(() => { delete process.env.COLLAB_REAUTH_INTERVAL_MS; vi.restoreAllMocks(); });

describe("reauthorizeDocuments", () => {
  it("asks once per (room, principal, write state), not once per connection", async () => {
    const verify = vi.fn<Verify>(async () => "keep");
    const r = await reauthorizeDocuments(
      docs({ "t:T:p:a": [guest("L"), guest("L"), guest("L"), member("u"), member("u", true)], "t:T:p:b": [guest("L")] }),
      verify,
    );
    expect(r.checks).toBe(4); // L-rw, u-rw and u-ro from a, L-rw from b
    expect(verify).toHaveBeenCalledTimes(4);
  });

  it("closes a closed group\'s connections after making a downgraded group read-only", async () => {
    const a = guest("L"), b = guest("L"), m = member("u");
    const r = await reauthorizeDocuments(docs({ "t:T:p:a": [a, b, m] }), async (ctx) =>
      ctx.principal.kind === "guest" ? "close" : "read-only",
    );
    expect([a.closed, b.closed, m.closed]).toEqual([true, true, true]);
    expect(m.readOnly).toBe(true);
    expect(r).toMatchObject({ closed: 2, downgraded: 1, errors: 0 });
  });

  it("keeps a group whose check throws and counts the error", async () => {
    const g = guest("L");
    const r = await reauthorizeDocuments(docs({ "t:T:p:a": [g] }), async () => { throw new Error("fga down"); });
    expect(g.closed).toBe(false);
    expect(r).toMatchObject({ checks: 1, errors: 1, closed: 0 });
  });

  it("leaves a connection with no principal (e.g. a direct connection) alone", async () => {
    const bare = { context: undefined, readOnly: false, closed: false, close() { this.closed = true; } };
    const verify = vi.fn<Verify>(async () => "close");
    await reauthorizeDocuments(new Map([["t:T:p:a", { getConnections: () => [bare] }]]), verify);
    expect(verify).not.toHaveBeenCalled();
    expect(bare.closed).toBe(false);
  });
});

describe("reauthIntervalMs", () => {
  it("defaults, accepts a valid value, and refuses nonsense", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(reauthIntervalMs()).toBe(DEFAULT_REAUTH_INTERVAL_MS);
    process.env.COLLAB_REAUTH_INTERVAL_MS = "30000";
    expect(reauthIntervalMs()).toBe(30000);
    for (const bad of ["0", "-5", "abc", "1.5", "99999999"]) {
      process.env.COLLAB_REAUTH_INTERVAL_MS = bad;
      expect(reauthIntervalMs()).toBe(DEFAULT_REAUTH_INTERVAL_MS);
    }
  });
});
