// @vitest-environment happy-dom
// apiFetch announces a 423 `workspace_removal_pending` refusal on window and still throws it.
import { describe, it, expect, vi, afterEach } from "vitest";
import { apiFetch, ApiError, WORKSPACE_FROZEN_EVENT, WORKSPACE_REMOVAL_PENDING } from "./apiClient";

const reply = (status: number, body: unknown) =>
  vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

afterEach(() => vi.unstubAllGlobals());

describe("a write refused during a workspace's removal grace", () => {
  it("is announced on window and still thrown as an ApiError carrying the code", async () => {
    vi.stubGlobal("fetch", reply(423, { code: WORKSPACE_REMOVAL_PENDING, message: "this workspace is scheduled for removal" }));
    const heard = vi.fn();
    window.addEventListener(WORKSPACE_FROZEN_EVENT, heard);
    try {
      const err = await apiFetch("/pages", "", { method: "POST", body: "{}" }).catch((e) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect((err as ApiError).status).toBe(423);
      expect((err as ApiError).code).toBe(WORKSPACE_REMOVAL_PENDING);
      expect(heard).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener(WORKSPACE_FROZEN_EVENT, heard);
    }
  });

  it("is not announced for other refusals, including other 423s", async () => {
    const heard = vi.fn();
    window.addEventListener(WORKSPACE_FROZEN_EVENT, heard);
    try {
      for (const [status, code] of [[423, "something_else"], [403, WORKSPACE_REMOVAL_PENDING], [409, "removal_already_scheduled"], [500, undefined]] as const) {
        vi.stubGlobal("fetch", reply(status, { code }));
        await apiFetch("/pages", "", { method: "POST", body: "{}" }).catch(() => {});
      }
      expect(heard).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(WORKSPACE_FROZEN_EVENT, heard);
    }
  });

  it("announces nothing for a successful read", async () => {
    vi.stubGlobal("fetch", reply(200, { ok: true }));
    const heard = vi.fn();
    window.addEventListener(WORKSPACE_FROZEN_EVENT, heard);
    try {
      expect(await apiFetch("/pages", "")).toEqual({ ok: true });
      expect(heard).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(WORKSPACE_FROZEN_EVENT, heard);
    }
  });
});
