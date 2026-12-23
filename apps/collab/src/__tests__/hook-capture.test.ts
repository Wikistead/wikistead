import { describe, it, expect, vi, beforeEach } from "vitest";

const captured = vi.hoisted(() => [] as Array<{ err: unknown; ctx: unknown }>);
vi.mock("@wikistead/hooks", async (orig) => ({
  ...(await orig<typeof import("@wikistead/hooks")>()),
  captureError: (err: unknown, ctx: unknown) => captured.push({ err, ctx }),
}));

const { captureHookErrors, isExpectedRefusal } = await import("../hook-capture.js");
const { makeCollabConfig } = await import("../collab-config.js");

beforeEach(() => {
  captured.length = 0;
});

class FakeExtension {
  stored = 0;
  async onStoreDocument(): Promise<void> {
    this.stored++; // `this` must still be the instance after wrapping
    throw new Error("relation \"pages\" does not exist");
  }
  async onLoadDocument(): Promise<void> {
    throw Object.assign(new Error("forbidden: no access"), { reason: "access_denied" });
  }
  onChange(): void {
    throw new Error("sync hook broke");
  }
  async afterStoreDocument(): Promise<string> {
    return "ok";
  }
}

describe("collab hook error capture", () => {
  it("reports a broken hook and rethrows the same error, with the hook name as the worker", async () => {
    const ext = captureHookErrors(new FakeExtension());
    const err = await ext.onStoreDocument().catch((e: unknown) => e);
    expect((err as Error).message).toBe('relation "pages" does not exist');
    expect(ext.stored).toBe(1);
    expect(ext instanceof FakeExtension).toBe(true);
    expect(captured).toEqual([{ err, ctx: { worker: "collab:onStoreDocument" } }]);
  });

  it("reports a synchronous throw too, and leaves a passing hook's value alone", async () => {
    const ext = captureHookErrors(new FakeExtension());
    expect(() => ext.onChange()).toThrow("sync hook broke");
    expect(await ext.afterStoreDocument()).toBe("ok");
    expect(captured.map((c) => (c.ctx as { worker: string }).worker)).toEqual(["collab:onChange"]);
  });

  it("does not report a deliberate refusal", async () => {
    const ext = captureHookErrors(new FakeExtension());
    await expect(ext.onLoadDocument()).rejects.toThrow("forbidden");
    expect(captured).toEqual([]);
    for (const refusal of [
      undefined, // Hocuspocus's own "stop the chain" (extension-redis rejects with nothing)
      new Error("forbidden: connection rate limited"),
      new Error("bad document name: x"),
      Object.assign(new Error("tenant open-document limit reached"), { reason: "tenant_open_document_limit" }),
      Object.assign(new Error('"exp" claim timestamp check failed'), { code: "ERR_JWT_EXPIRED" }),
      Object.assign(new Error("signature verification failed"), { code: "ERR_JWS_SIGNATURE_VERIFICATION_FAILED" }),
    ]) expect(isExpectedRefusal(refusal), String(refusal)).toBe(true);
    for (const broken of [new Error("connect ECONNREFUSED"), Object.assign(new Error("x"), { code: "ECONNRESET" })]) {
      expect(isExpectedRefusal(broken), String(broken)).toBe(false);
    }
  });

  it("wraps once however many times it is applied", async () => {
    const ext = captureHookErrors(captureHookErrors(new FakeExtension()));
    await ext.onStoreDocument().catch(() => {});
    expect(captured).toHaveLength(1);
  });

  it("the shipped configuration wraps every extension's hooks and onAuthenticate", async () => {
    const config = makeCollabConfig({ rateValkey: {} as never, extensions: [new FakeExtension() as never] })!;
    const exts = config.extensions as unknown as Array<Record<string, unknown>>;
    expect(exts.length).toBeGreaterThanOrEqual(5); // the fake + cap, guest expiry, reauth, unload guard
    for (const e of exts) {
      for (const [name, fn] of Object.entries(e)) {
        if (/^(on|before|after)[A-Z]/.test(name) && typeof fn === "function") expect((fn as { name: string }).name, name).toBe("wrapped");
      }
    }
    expect((config.onAuthenticate as { name: string }).name).toBe("wrapped");
    const fake = exts[0] as unknown as FakeExtension;
    await fake.onStoreDocument().catch(() => {});
    expect(captured).toHaveLength(1);
  });
});
