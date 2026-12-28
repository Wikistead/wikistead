// At connect a batch item with an `error` is a denial, but it keeps an open connection. The dev-token
// bypass is re-checked on tenant membership alone, as at connect.
import { describe, it, expect, vi } from "vitest";
import { checkMemberAccess } from "@wikistead/authz";
import { authenticate, reauthorize, type AuthResult } from "../authenticate.js";
import { reauthorizeDocuments, makePassRunner, type Verify } from "../reauth.js";

type Item = { allowed?: boolean; error?: { message: string } };
function stubFga(opts: { member?: boolean; edit?: Item; view?: Item }) {
  const calls = { check: 0, batchCheck: 0 };
  const fga = {
    check: async () => { calls.check++; return { allowed: opts.member ?? true }; },
    batchCheck: async () => {
      calls.batchCheck++;
      return {
        result: [
          { request: { relation: "edit" }, ...(opts.edit ?? { allowed: false }) },
          { request: { relation: "view" }, ...(opts.view ?? { allowed: false }) },
        ],
      };
    },
  };
  return { fga: fga as never, calls };
}

const DOC = "t:T:p:P";
const member = (extra: Record<string, unknown> = {}): AuthResult =>
  ({ principal: { kind: "member", tenantId: "T", userId: "u1", groups: [], ...extra }, readOnly: false }) as AuthResult;
const itemError = { error: { message: "store timeout" } };

describe("a batch item error during re-authorization", () => {
  it("is read as no access at connect time", async () => {
    const { fga } = stubFga({ edit: itemError, view: itemError });
    expect(await checkMemberAccess(fga, "u1", { type: "page", id: "P" })).toBeNull();
  });

  it("makes re-authorization throw instead of closing", async () => {
    for (const items of [{ edit: itemError, view: itemError }, { edit: itemError, view: { allowed: true } }, { edit: { allowed: false }, view: itemError }]) {
      const { fga } = stubFga(items);
      await expect(reauthorize(member(), false, DOC, { fga })).rejects.toThrow(/item error/);
    }
  });

  it("keeps the connection and counts an error", async () => {
    const { fga } = stubFga({ edit: itemError, view: itemError });
    const c = { context: member(), readOnly: false, closed: false, close() { this.closed = true; } };
    const r = await reauthorizeDocuments(new Map([[DOC, { getConnections: () => [c] }]]), (ctx, ro, d, pass) =>
      reauthorize(ctx, ro, d, { ...pass, fga }));
    expect(c.closed).toBe(false);
    expect(r).toMatchObject({ errors: 1, closed: 0, downgraded: 0 });
  });

  it("still closes on a clean denial", async () => {
    const { fga } = stubFga({ edit: { allowed: false }, view: { allowed: false } });
    expect(await reauthorize(member(), false, DOC, { fga })).toBe("close");
  });

  it("closes when only view is left, whether the connection could write or not", async () => {
    const { fga } = stubFga({ edit: { allowed: false }, view: { allowed: true } });
    expect(await reauthorize(member(), false, DOC, { fga })).toBe("close");
    expect(await reauthorize(member(), true, DOC, { fga })).toBe("close");
  });
});

describe("dev-token bypass during re-authorization", () => {
  it("keeps a dev-token member with no page grant", async () => {
    const { fga, calls } = stubFga({ member: true });
    expect(await reauthorize(member({ via: "dev-token" }), false, DOC, { fga })).toBe("keep");
    expect(calls.batchCheck).toBe(0); // no page check, the same as authenticate()'s bypass
  });

  it("keeps the dev-token connection on a page with no grant against the real store", async () => {
    const doc = "t:tenant_dev:p:reauth-dev-token-no-grant";
    const admitted = await authenticate({ token: "dev-token", documentName: doc });
    expect(admitted.principal).toMatchObject({ kind: "member", userId: "dev-user", via: "dev-token" });
    expect(await reauthorize(admitted, admitted.readOnly, doc)).toBe("keep");
  });

  it("closes it once dev-user is no longer a tenant member", async () => {
    const { fga } = stubFga({ member: false });
    expect(await reauthorize(member({ via: "dev-token" }), false, DOC, { fga })).toBe("close");
  });

  it("closes an ordinary member with no page grant", async () => {
    const { fga } = stubFga({ member: true });
    expect(await reauthorize(member(), false, DOC, { fga })).toBe("close");
  });

  it("ignores the bypass marker in production", async () => {
    const prev = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      const { fga } = stubFga({ member: true });
      expect(await reauthorize(member({ via: "dev-token" }), false, DOC, { fga })).toBe("close");
    } finally {
      process.env.NODE_ENV = prev;
    }
  });
});

describe("tenant membership is asked once per (tenant, user) per pass", () => {
  it("checks membership once for a member in three rooms", async () => {
    const { fga, calls } = stubFga({ member: true, edit: { allowed: true }, view: { allowed: true } });
    const conns = () => [{ context: member(), readOnly: false, close() {} }];
    const documents = new Map([
      ["t:T:p:A", { getConnections: conns }],
      ["t:T:p:B", { getConnections: conns }],
      ["t:T:p:C", { getConnections: conns }],
    ]);
    await reauthorizeDocuments(documents, (ctx, ro, d, pass) => reauthorize(ctx, ro, d, { ...pass, fga }));
    expect(calls.check).toBe(1);
    expect(calls.batchCheck).toBe(3); // the page question is per room
  });
});

describe("makePassRunner", () => {
  const room = () => new Map([[DOC, { getConnections: () => [{ context: member(), readOnly: false, close() {} }] }]]);

  it("warns when a pass takes longer than the interval", async () => {
    let t = 0;
    const log = { warn: vi.fn(), error: vi.fn() };
    const run = makePassRunner({ intervalMs: 100, now: () => t, log, verify: async () => { t += 250; return "keep"; } });
    await run(room());
    expect(log.warn).toHaveBeenCalledWith(expect.stringMatching(/took 250ms .* longer than the 100ms interval/));
  });

  it("counts consecutive passes with FGA errors and resets on a clean pass", async () => {
    const log = { warn: vi.fn(), error: vi.fn() };
    let fail = true;
    const verify: Verify = async () => { if (fail) throw new Error("down"); return "keep"; };
    const run = makePassRunner({ intervalMs: 1000, log, verify });
    await run(room());
    await run(room());
    expect(run.state.consecutiveErrorPasses).toBe(2);
    expect(log.error).toHaveBeenLastCalledWith(expect.stringContaining("consecutiveErrorPasses=2"));
    fail = false;
    await run(room());
    expect(run.state.consecutiveErrorPasses).toBe(0);
  });
});
