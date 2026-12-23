// @vitest-environment happy-dom
// Error message mapping, and the mutation error fallback that toasts each failure exactly once.
// Uses real ApiErrors and a real QueryClient so the onError / catch / fallback ordering is exercised.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";

const toasts: string[] = [];
vi.mock("../ui/toast", () => ({
  notify: { error: (title: string, opts?: { description?: string }) => { toasts.push(opts?.description ? `${title} | ${opts.description}` : title); } },
}));

await import("../i18n"); // the fallback words through the app's own i18next instance
const { apiErrorFrom } = await import("./apiClient");
const { problemReasonKey, problemMessage, notifyProblem, isClaimed } = await import("./problem-message");
const { mutationErrorFallback } = await import("./queryClient");
const { useMutation } = await import("./mutation");
const table = (await import("./problem-codes.json")).default as { messages: Record<string, string> };

const t = (k: string) => `T(${k})`;
const problemErr = (status: number, code: string) => apiErrorFrom(status, "/x", { type: "t", title: "x", status, detail: "English detail", code, error: "English detail" });

describe("picks problemReasonKey by code first, then by status", () => {
  it.each([
    [402, "storage_quota", "errors.storageQuota"],
    [403, "page_creation_policy", "errors.pageCreationPolicy"],
    [403, "upgrade_required", "errors.upgradeRequired"],
    [402, "seat_limit", "errors.seatLimit"],
    [422, "mass_delete", "errors.massDelete"],
    [422, "banned_content", "errors.bannedContent"],
    [429, "publish_rate", "errors.publishRate"],
    [413, "image_too_large", "errors.imageTooLarge"],
  ])("%i %s -> %s", (status, code, key) => {
    expect(problemReasonKey(problemErr(status, code))).toBe(key);
  });

  it("maps an unknown entitlement code to the plan message", () => {
    expect(problemReasonKey(problemErr(403, "brandNewFeature_not_entitled"))).toBe("errors.upgradeRequired");
  });

  it.each([
    [403, "forbidden", "errors.forbidden"],
    [404, "not_found", "errors.notFound"],
    [413, "FST_ERR_CTP_BODY_TOO_LARGE", "errors.tooLarge"], // Fastify's own body limit: a status, no code of ours
    [429, "rate_limited", "errors.rateLimited"],
    [402, "payment_required", "errors.planLimit"],
    [500, "internal_error", "errors.serverFault"],
    [503, "unavailable", "errors.serverFault"],
  ])("an unknown or default code falls to its status: %i %s -> %s", (status, code, key) => {
    expect(problemReasonKey(problemErr(status, code))).toBe(key);
  });

  it("maps a fetch TypeError to the network message", () => {
    expect(problemReasonKey(new TypeError("Failed to fetch"))).toBe("errors.network");
  });

  it("returns no reason for an unknown 400/409 or a plain Error", () => {
    expect(problemReasonKey(problemErr(400, "bad_request"))).toBeNull();
    expect(problemReasonKey(problemErr(409, "conflict"))).toBeNull();
    expect(problemReasonKey(new Error("boom"))).toBeNull();
  });

  it("every code in the table maps to a key under errors.", () => {
    for (const [code, key] of Object.entries(table.messages)) {
      expect(problemReasonKey(problemErr(400, code)), code).toBe(key);
      expect(key.startsWith("errors."), code).toBe(true);
    }
  });
});

describe("problemMessage / notifyProblem never render server text", () => {
  beforeEach(() => { toasts.length = 0; });

  it("prefers reason, then context, then status, then the generic message", () => {
    expect(problemMessage(problemErr(402, "storage_quota"), t, "toast.publishFailed")).toBe("T(errors.storageQuota)");
    expect(problemMessage(problemErr(409, "conflict"), t, "toast.publishFailed")).toBe("T(toast.publishFailed)");
    expect(problemMessage(problemErr(409, "conflict"), t)).toBe("T(errors.conflict)");
    expect(problemMessage(problemErr(400, "bad_request"), t)).toBe("T(errors.badRequest)");
    expect(problemMessage(new Error("Something English"), t)).toBe("T(errors.generic)");
    expect(problemMessage(problemErr(402, "storage_quota"), t)).not.toContain("English detail");
  });

  it("puts the reason in a titled toast's description and claims the error", () => {
    const err = problemErr(402, "storage_quota");
    notifyProblem(err, t, "toast.publishFailed");
    expect(toasts).toEqual(["T(toast.publishFailed) | T(errors.storageQuota)"]);
    expect(isClaimed(err)).toBe(true);
    notifyProblem(problemErr(409, "conflict"), t, "toast.publishFailed");
    expect(toasts[1]).toBe("T(toast.publishFailed)");
  });
});

describe("global mutation error fallback", () => {
  beforeEach(() => { toasts.length = 0; });

  it("toasts an unclaimed error but not a claimed one", () => {
    const run: (() => void)[] = [];
    const a = problemErr(403, "page_creation_policy");
    const b = problemErr(403, "page_creation_policy");
    mutationErrorFallback(a, (fn) => run.push(fn));
    mutationErrorFallback(b, (fn) => run.push(fn));
    problemMessage(b, t); // a local handler worded b
    run.forEach((fn) => fn());
    expect(toasts.length).toBe(1);
    expect(toasts[0]).not.toContain("English");
  });
});

describe("claiming useMutation with a real MutationCache", () => {
  let root: Root;
  let host: HTMLDivElement;
  let fallbacks: number;
  let qc: QueryClient;
  let api: ReturnType<typeof useMutation<unknown, unknown, void>>;

  beforeEach(async () => {
    toasts.length = 0;
    fallbacks = 0;
    qc = new QueryClient({
      mutationCache: new MutationCache({ onError: (err) => mutationErrorFallback(err, (fn) => { setTimeout(() => { const before = toasts.length; fn(); fallbacks += toasts.length - before; }, 0); }) }),
      defaultOptions: { mutations: { networkMode: "always" } },
    });
    function Probe() {
      api = useMutation<unknown, unknown, void>({ mutationFn: async () => { throw problemErr(402, "storage_quota"); } });
      return null;
    }
    host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () => { root.render(createElement(QueryClientProvider, { client: qc }, createElement(Probe))); });
  });
  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });
  const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });

  it("toasts the fallback once for mutate() without a handler", async () => {
    await act(async () => { api.mutate(); });
    await settle();
    expect(fallbacks).toBe(1);
    expect(toasts.length).toBe(1);
    expect(toasts[0]).not.toContain("English detail");
  });

  it("runs only the local handler for mutate() with a local onError", async () => {
    let local = 0;
    await act(async () => { api.mutate(undefined, { onError: () => { local++; } }); });
    await settle();
    expect(local).toBe(1);
    expect(fallbacks).toBe(0);
  });

  it("does not toast the fallback for mutateAsync() inside try/catch", async () => {
    let caught = 0;
    await act(async () => { try { await api.mutateAsync(); } catch { caught++; } });
    await settle();
    expect(caught).toBe(1);
    expect(fallbacks).toBe(0);
  });
});
