import type { TranscludeResolver } from "./live-preview/decorations";
import { type Bearer, bearerValue } from "../data/apiClient";

const API_URL = (import.meta as any).env?.VITE_API_URL ?? "/api";

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

// Page embeds: the server checks `view` on the embedded page. Denied, cycle, depth and missing all give
// null, so hidden pages can't be probed. A request the server never answered rejects, so the block can
// offer a retry: that says nothing about the page.
export function makeTranscludeResolver(token: Bearer, hostPageId: string, fetcher: Fetcher = fetch): TranscludeResolver {
  return makeResolver(`${API_URL}/pages/${encodeURIComponent(hostPageId)}/transclude`, token, fetcher);
}

// Public views: the route checks both pages as user:anonymous and 404s otherwise.
export function makePublicTranscludeResolver(hostPageId: string, fetcher: Fetcher = fetch): TranscludeResolver {
  return makeResolver(`${API_URL}/public/pages/${encodeURIComponent(hostPageId)}/transclude`, "", fetcher);
}

/** Answers from in front of the application: rate limit and gateway. */
const UNANSWERED = new Set([429, 502, 503, 504]);

function makeResolver(baseUrl: string, token: Bearer, fetcher: Fetcher): TranscludeResolver {
  return async (refId) => {
    const ref = refId.trim();
    if (!ref) return null;
    const res = await fetcher(
      `${baseUrl}/${encodeURIComponent(ref)}`,
      { credentials: "include", headers: (() => { const t = bearerValue(token); return (t ? { Authorization: `Bearer ${t}` } : {}) as Record<string, string>; })() },
    );
    if (UNANSWERED.has(res.status)) throw new Error(`page embed request failed (${res.status})`);
    if (res.status !== 200) return null; // denied, missing, cycle or depth
    try {
      const body = (await res.json()) as { content?: string };
      return typeof body.content === "string" ? body.content : null;
    } catch {
      return null; // not a readable answer
    }
  };
}
