// streamAssistant and confirmAssistantTool against a mocked global fetch.
import { describe, it, expect, vi, afterEach } from "vitest";
import { streamAssistant, confirmAssistantTool, CONFIRM_REQUIRED_TOOLS } from "./assistant-client";

function sseResponse(lines: string[], status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(new TextEncoder().encode(lines.map((l) => `data: ${l}\n\n`).join("")));
      c.close();
    },
  });
  return new Response(body, { status });
}

async function collect<T>(gen: AsyncGenerator<T>): Promise<T[]> {
  const out: T[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("streamAssistant", () => {
  it("yields invocationId, then every loop event verbatim, then streamDone", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => sseResponse([
      JSON.stringify({ invocationId: "inv-1" }),
      JSON.stringify({ type: "delta", text: "Hello" }),
      JSON.stringify({ type: "tool_call", id: "t1", name: "search", args: { query: "x" } }),
      JSON.stringify({ type: "tool_result", id: "t1", name: "search", result: { results: [] }, isError: false }),
      JSON.stringify({ type: "done", turns: 1, stoppedReason: "end_turn" }),
      JSON.stringify({ streamDone: true, failed: false }),
    ])));

    const events = await collect(streamAssistant("hi", [], {}, "tok"));
    expect(events).toEqual([
      { type: "invocationId", invocationId: "inv-1" },
      { type: "delta", text: "Hello" },
      { type: "tool_call", id: "t1", name: "search", args: { query: "x" } },
      { type: "tool_result", id: "t1", name: "search", result: { results: [] }, isError: false },
      { type: "done", turns: 1, stoppedReason: "end_turn" },
      { type: "streamDone", failed: false },
    ]);
  });

  it("sends prompt/history/ambient-context fields in the request body", async () => {
    let capturedBody: unknown;
    vi.stubGlobal("fetch", vi.fn(async (_url: string, init: RequestInit) => {
      capturedBody = JSON.parse(init.body as string);
      return sseResponse([JSON.stringify({ streamDone: true, failed: false })]);
    }));
    await collect(streamAssistant(
      "summarize this",
      [{ role: "user", text: "earlier" }],
      { openPage: { id: "p1", title: "Foo" }, spaceId: "s1" },
      "tok",
    ));
    expect(capturedBody).toEqual({
      prompt: "summarize this",
      history: [{ role: "user", text: "earlier" }],
      openPage: { id: "p1", title: "Foo" },
      spaceId: "s1",
    });
  });

  it("yields the status and problem code for a non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ code: "ai_disabled", error: "ai not enabled for this tenant" }), { status: 403 })));
    const events = await collect(streamAssistant("hi", [], {}, "tok"));
    expect(events).toEqual([{ type: "error", status: 403, code: "ai_disabled" }]);
  });

  it("yields a generic error on network failure without throwing", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("network down"); }));
    const events = await collect(streamAssistant("hi", [], {}, "tok"));
    expect(events).toEqual([{ type: "error" }]);
  });
});

describe("confirmAssistantTool", () => {
  it("POSTs {toolCallId, proceed} to the invocation's confirm endpoint and reports ok", async () => {
    let capturedUrl = "", capturedBody: unknown;
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
      capturedUrl = url;
      capturedBody = JSON.parse(init.body as string);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
    const ok = await confirmAssistantTool("inv-1", "t1", true, "tok");
    expect(ok).toBe(true);
    expect(capturedUrl).toContain("/ai/assistant/inv-1/confirm");
    expect(capturedBody).toEqual({ toolCallId: "t1", proceed: true });
  });

  it("reports false for a non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "no pending confirmation" }), { status: 404 })));
    expect(await confirmAssistantTool("inv-x", "t1", false, "tok")).toBe(false);
  });

  it("reports false on network failure", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    expect(await confirmAssistantTool("inv-x", "t1", true, "tok")).toBe(false);
  });
});

// The client decides which tools need confirmation by name, so its set must match the server's.
describe("CONFIRM_REQUIRED_TOOLS", () => {
  it("contains create_comment and publish_page", () => {
    expect([...CONFIRM_REQUIRED_TOOLS].sort()).toEqual(["create_comment", "publish_page"]);
  });
});

describe("assistantErrorText", () => {
  it("localizes a coded refusal instead of showing the server's text", async () => {
    const i18n = (await import("../i18n")).default;
    const { assistantErrorText } = await import("./AssistantPanel");
    const t = (k: string) => i18n.t(k);
    expect(assistantErrorText({ status: 403, code: "ai_disabled" }, t)).toBe(t("errors.aiDisabled"));
    expect(assistantErrorText({ status: 503, code: "ai_not_configured" }, t)).toBe(t("errors.aiNotConfigured"));
    expect(assistantErrorText({ code: "ai_provider_upstream_error" }, t)).toBe(t("errors.aiUpstream"));
    expect(assistantErrorText({}, t)).toBe(t("editorAi.failed"));
  });
});
