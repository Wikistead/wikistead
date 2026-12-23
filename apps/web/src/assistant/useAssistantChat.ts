import { useCallback, useEffect, useRef, useState } from "react";
import type { Bearer } from "../data/apiClient";
import {
  streamAssistant, confirmAssistantTool, CONFIRM_REQUIRED_TOOLS,
  type AssistantConversationTurn, type AssistantAmbientContext, type AssistantStreamEvent,
} from "./assistant-client";

// The assistant conversation state, held by PageRoute so it survives closing the panel and moving
// between pages.

export interface AssistantToolItem {
  kind: "tool";
  id: string;
  name: string;
  args: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  awaitingConfirm: boolean;
}
export type AssistantChatItem =
  | { kind: "user"; text: string }
  | { kind: "assistant"; text: string; done: boolean }
  | AssistantToolItem
  | { kind: "error"; status?: number; code?: string }; // worded at render, from the code

export function buildHistory(items: readonly AssistantChatItem[]): AssistantConversationTurn[] {
  // History is text only (see AIConversationTurn): tool items are dropped.
  const turns: AssistantConversationTurn[] = [];
  for (const item of items) {
    if (item.kind === "user") turns.push({ role: "user", text: item.text });
    else if (item.kind === "assistant" && item.text.trim()) turns.push({ role: "assistant", text: item.text });
  }
  return turns;
}

// Transcript reducer, kept pure so it can be unit-tested without rendering.
export function applyAssistantEvent(items: readonly AssistantChatItem[], ev: AssistantStreamEvent): AssistantChatItem[] {
  if (ev.type === "invocationId" || ev.type === "streamDone") return [...items];
  if (ev.type === "error") return [...items, { kind: "error", ...(ev.status !== undefined ? { status: ev.status } : {}), ...(ev.code ? { code: ev.code } : {}) }];
  if (ev.type === "delta") {
    const last = items.at(-1);
    if (last?.kind === "assistant" && !last.done) {
      return [...items.slice(0, -1), { ...last, text: last.text + ev.text }];
    }
    return [...items, { kind: "assistant", text: ev.text, done: false }];
  }
  if (ev.type === "tool_call") {
    return [...items, { kind: "tool", id: ev.id, name: ev.name, args: ev.args, awaitingConfirm: CONFIRM_REQUIRED_TOOLS.has(ev.name) }];
  }
  if (ev.type === "tool_result") {
    return items.map((item) =>
      item.kind === "tool" && item.id === ev.id
        ? { ...item, result: ev.result, isError: ev.isError, awaitingConfirm: false }
        : item);
  }
  // ev.type === "done"
  const last = items.at(-1);
  return last?.kind === "assistant" && !last.done ? [...items.slice(0, -1), { ...last, done: true }] : [...items];
}

export function useAssistantChat(bearer: Bearer, ambient: AssistantAmbientContext) {
  const [items, setItems] = useState<AssistantChatItem[]>([]);
  const [busy, setBusy] = useState(false);
  const invocationIdRef = useRef<string | null>(null);
  // Aborted on unmount so a stream (and its billed usage) does not outlive the page that started it.
  const abortRef = useRef<AbortController | null>(null);
  useEffect(() => () => abortRef.current?.abort(), []);

  const send = useCallback(async (text: string) => {
    const prompt = text.trim();
    if (!prompt || busy) return;
    const history = buildHistory(items);
    setItems((prev) => [...prev, { kind: "user", text: prompt }]);
    setBusy(true);
    invocationIdRef.current = null;
    const controller = new AbortController();
    abortRef.current = controller;

    for await (const ev of streamAssistant(prompt, history, ambient, bearer, controller.signal)) {
      if (controller.signal.aborted) break; // unmounted mid-stream, so stop touching state
      if (ev.type === "invocationId") { invocationIdRef.current = ev.invocationId; continue; }
      if (ev.type === "streamDone") { setBusy(false); continue; }
      setItems((prev) => applyAssistantEvent(prev, ev));
    }
    if (!controller.signal.aborted) setBusy(false);
  }, [items, busy, ambient, bearer]);

  const pending = items.find((i): i is AssistantToolItem => i.kind === "tool" && i.awaitingConfirm) ?? null;

  // Echo the server's tool-call id so a stale confirm cannot apply to a later call.
  const confirm = useCallback(async (proceed: boolean) => {
    const invocationId = invocationIdRef.current;
    if (!invocationId || !pending) return;
    await confirmAssistantTool(invocationId, pending.id, proceed, bearer);
  }, [bearer, pending]);

  return { items, busy, send, confirm, pendingConfirmTool: pending };
}
