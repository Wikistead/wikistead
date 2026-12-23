// The transcript reducer (applyAssistantEvent) and buildHistory.
import { describe, it, expect } from "vitest";
import { applyAssistantEvent, buildHistory, type AssistantChatItem } from "./useAssistantChat";

describe("applyAssistantEvent", () => {
  it("a delta starts a new assistant bubble when the transcript is empty", () => {
    const items = applyAssistantEvent([], { type: "delta", text: "Hel" });
    expect(items).toEqual([{ kind: "assistant", text: "Hel", done: false }]);
  });

  it("appends consecutive deltas to the trailing assistant bubble", () => {
    let items: AssistantChatItem[] = [];
    items = applyAssistantEvent(items, { type: "delta", text: "Hel" });
    items = applyAssistantEvent(items, { type: "delta", text: "lo" });
    expect(items).toEqual([{ kind: "assistant", text: "Hello", done: false }]);
  });

  it("starts a new bubble after a finished one", () => {
    let items: AssistantChatItem[] = [{ kind: "assistant", text: "first", done: true }];
    items = applyAssistantEvent(items, { type: "delta", text: "second" });
    expect(items).toEqual([
      { kind: "assistant", text: "first", done: true },
      { kind: "assistant", text: "second", done: false },
    ]);
  });

  it("done finalizes the trailing in-progress bubble", () => {
    const items = applyAssistantEvent(
      [{ kind: "assistant", text: "Hello", done: false }],
      { type: "done", turns: 1, stoppedReason: "end_turn" },
    );
    expect(items).toEqual([{ kind: "assistant", text: "Hello", done: true }]);
  });

  it("done without an in-progress bubble is a no-op", () => {
    const before: AssistantChatItem[] = [{ kind: "tool", id: "t1", name: "search", args: {}, awaitingConfirm: false, result: { results: [] }, isError: false }];
    const items = applyAssistantEvent(before, { type: "done", turns: 1, stoppedReason: "end_turn" });
    expect(items).toEqual(before);
  });

  it("a tool_call for other tools starts with awaitingConfirm: false", () => {
    const items = applyAssistantEvent([], { type: "tool_call", id: "t1", name: "search", args: { query: "x" } });
    expect(items).toEqual([{ kind: "tool", id: "t1", name: "search", args: { query: "x" }, awaitingConfirm: false }]);
  });

  it("a tool_call for create_comment/publish_page starts with awaitingConfirm: true", () => {
    for (const name of ["create_comment", "publish_page"]) {
      const items = applyAssistantEvent([], { type: "tool_call", id: "t1", name, args: {} });
      expect(items, name).toEqual([{ kind: "tool", id: "t1", name, args: {}, awaitingConfirm: true }]);
    }
  });

  it("tool_result updates the matching tool item and clears awaitingConfirm", () => {
    const before: AssistantChatItem[] = [
      { kind: "tool", id: "t1", name: "create_comment", args: {}, awaitingConfirm: true },
      { kind: "tool", id: "t2", name: "search", args: {}, awaitingConfirm: false },
    ];
    const items = applyAssistantEvent(before, { type: "tool_result", id: "t1", name: "create_comment", result: { threadId: "th1" }, isError: false });
    expect(items).toEqual([
      { kind: "tool", id: "t1", name: "create_comment", args: {}, awaitingConfirm: false, result: { threadId: "th1" }, isError: false },
      { kind: "tool", id: "t2", name: "search", args: {}, awaitingConfirm: false },
    ]);
  });

  it("an error event appends an error item and leaves the bubble alone", () => {
    const items = applyAssistantEvent(
      [{ kind: "assistant", text: "partial", done: false }],
      { type: "error", code: "ai_provider_upstream_error" },
    );
    expect(items).toEqual([
      { kind: "assistant", text: "partial", done: false },
      { kind: "error", code: "ai_provider_upstream_error" },
    ]);
  });

  it("invocationId and streamDone events are no-ops on the transcript itself", () => {
    const before: AssistantChatItem[] = [{ kind: "user", text: "hi" }];
    expect(applyAssistantEvent(before, { type: "invocationId", invocationId: "x" })).toEqual(before);
    expect(applyAssistantEvent(before, { type: "streamDone", failed: false })).toEqual(before);
  });
});

describe("buildHistory", () => {
  it("keeps only user and assistant text turns", () => {
    const items: AssistantChatItem[] = [
      { kind: "user", text: "summarize page Foo" },
      { kind: "tool", id: "t1", name: "get_page", args: {}, awaitingConfirm: false, result: {}, isError: false },
      { kind: "assistant", text: "Foo is about widgets.", done: true },
      { kind: "error", status: 500 },
    ];
    expect(buildHistory(items)).toEqual([
      { role: "user", text: "summarize page Foo" },
      { role: "assistant", text: "Foo is about widgets." },
    ]);
  });

  it("drops a blank or in-progress assistant bubble", () => {
    const items: AssistantChatItem[] = [
      { kind: "user", text: "hi" },
      { kind: "assistant", text: "", done: false },
    ];
    expect(buildHistory(items)).toEqual([{ role: "user", text: "hi" }]);
  });
});
