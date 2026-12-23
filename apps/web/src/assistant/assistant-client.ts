import { bearerValue, type Bearer } from "../data/apiClient";

// SSE client for POST /ai/assistant/stream. EventSource cannot send a body or a Bearer header, so
// this reads the stream by hand like ai-transform-client.ts. The first frame is `{invocationId}`;
// every later frame is an `AIToolLoopEvent`.
const API_URL = ((import.meta as unknown as { env?: Record<string, string> }).env?.VITE_API_URL) ?? "/api";

// Copies of `AIConversationTurn` / `AIToolLoopEvent` from packages/hooks/src/ai-provider.ts.
// Duplicated so apps/web does not depend on the server-side @wikistead/hooks package.
export interface AssistantConversationTurn {
  readonly role: "user" | "assistant";
  readonly text: string;
}
export type AssistantLoopEvent =
  | { type: "delta"; text: string }
  | { type: "tool_call"; id: string; name: string; args: Record<string, unknown> }
  | { type: "tool_result"; id: string; name: string; result: unknown; isError: boolean }
  | { type: "done"; inputTokens?: number; outputTokens?: number; turns: number; stoppedReason: "end_turn" | "max_turns" | "deadline" | "authz_denied" };

export type AssistantStreamEvent =
  | { type: "invocationId"; invocationId: string }
  | AssistantLoopEvent
  // Status and problem code only, because the panel localizes the message. Both absent means no response.
  | { type: "error"; status?: number; code?: string }
  | { type: "streamDone"; failed: boolean };

export interface AssistantAmbientContext {
  openPage?: { id: string; title: string };
  spaceId?: string;
  selection?: string;
}

export async function* streamAssistant(
  prompt: string,
  history: readonly AssistantConversationTurn[],
  context: AssistantAmbientContext,
  bearer: Bearer,
  signal?: AbortSignal,
): AsyncGenerator<AssistantStreamEvent> {
  const token = bearerValue(bearer);
  let res: Response;
  try {
    res = await fetch(`${API_URL}/ai/assistant/stream`, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ prompt, history, ...context }),
      signal,
    });
  } catch {
    // Also reached on AbortError. The caller aborted on unmount and is no longer listening.
    if (signal?.aborted) return;
    yield { type: "error" };
    return;
  }
  if (!res.ok || !res.body) {
    let code: string | undefined;
    try {
      const body = (await res.json()) as { code?: unknown };
      if (typeof body?.code === "string") code = body.code;
    } catch {
      /* a non-JSON error body: the status alone says what it can */
    }
    yield { type: "error", status: res.status, ...(code ? { code } : {}) };
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let sep: number;
      while ((sep = buf.indexOf("\n\n")) !== -1) {
        const block = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const line = block.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const data = JSON.parse(line.slice(5).trim()) as Record<string, unknown>;
        if (typeof data.invocationId === "string") yield { type: "invocationId", invocationId: data.invocationId };
        else if (typeof data.error === "string") yield { type: "error", ...(typeof data.code === "string" ? { code: data.code } : {}) };
        else if (data.streamDone === true) yield { type: "streamDone", failed: data.failed === true };
        else yield data as unknown as AssistantLoopEvent;
      }
    }
  } catch {
    if (signal?.aborted) return; // a deliberate abort (unmount) cancels the reader too, and is not an error to show
    yield { type: "error" };
  } finally {
    reader.releaseLock();
  }
}

// Resolves a paused create_comment/publish_page tool call. `toolCallId` is the id from the
// `tool_call` event, so a stale or duplicate POST cannot confirm a later call in the same invocation.
export async function confirmAssistantTool(invocationId: string, toolCallId: string, proceed: boolean, bearer: Bearer): Promise<boolean> {
  const token = bearerValue(bearer);
  try {
    const res = await fetch(`${API_URL}/ai/assistant/${encodeURIComponent(invocationId)}/confirm`, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ toolCallId, proceed }),
    });
    return res.ok;
  } catch {
    return false;
  }
}

// Mirrors CONFIRM_REQUIRED_TOOLS in the server's confirmation-gate.ts (separate packages, so not imported).
export const CONFIRM_REQUIRED_TOOLS = new Set(["create_comment", "publish_page"]);
