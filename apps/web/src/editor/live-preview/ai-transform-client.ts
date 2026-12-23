import { bearerValue, type Bearer } from "../../data/apiClient";

// SSE client for POST /ai/transform. EventSource cannot be used: the call needs a body and a Bearer
// header. Mirrors readSSE in apps/server/src/ai/providers.ts. The route sends no `event:` lines.
const API_URL = ((import.meta as unknown as { env?: Record<string, string> }).env?.VITE_API_URL) ?? "/api";

export type AiTransformEvent = { delta: string } | { error: string } | { done: true };

export async function* streamAiTransform(
  action: string,
  text: string,
  param: string | undefined,
  bearer: Bearer,
): AsyncGenerator<AiTransformEvent> {
  const token = bearerValue(bearer);
  let res: Response;
  try {
    res = await fetch(`${API_URL}/ai/transform`, {
      method: "POST",
      credentials: "include",
      headers: {
        "content-type": "application/json",
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: JSON.stringify({ action, text, ...(param ? { param } : {}) }),
    });
  } catch {
    yield { error: "AI request failed" };
    return;
  }
  if (!res.ok || !res.body) {
    let message = "AI request failed";
    try {
      const body = (await res.json()) as { error?: string };
      if (typeof body?.error === "string") message = body.error;
    } catch {
      /* non-JSON error body: keep the generic message */
    }
    yield { error: message };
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
        const data = JSON.parse(line.slice(5).trim()) as { delta?: string; error?: string; done?: boolean };
        if (typeof data.delta === "string") yield { delta: data.delta };
        else if (typeof data.error === "string") yield { error: data.error };
        else if (data.done) yield { done: true };
      }
    }
  } catch {
    yield { error: "AI request failed" };
  } finally {
    reader.releaseLock();
  }
}
