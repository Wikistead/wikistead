import type { MemberStatusResolver } from "./live-preview/decorations";
import type { Bearer } from "../data/apiClient";

const API_URL = (import.meta as { env?: { VITE_API_URL?: string } }).env?.VITE_API_URL ?? "/api";

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

// Mention chip status: live members and who can view the page. On failure returns null, so chips
// stay as authored.
export function makeMemberStatusResolver(bearer: Bearer, pageId: string | null, fetcher: Fetcher = fetch): MemberStatusResolver {
  return async (ids: string[]) => {
    if (!ids.length) return { live: new Set<string>(), canView: pageId ? new Set<string>() : null };
    try {
      const token = typeof bearer === "function" ? bearer() : bearer;
      const res = await fetcher(`${API_URL}/members/status`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(pageId ? { ids, pageId } : { ids }),
      });
      if (res.status !== 200) return null;
      const data = (await res.json()) as { live?: unknown; canView?: unknown };
      if (!Array.isArray(data.live)) return null;
      const strings = (a: unknown[]) => new Set(a.filter((x): x is string => typeof x === "string"));
      return { live: strings(data.live), canView: Array.isArray(data.canView) ? strings(data.canView) : null };
    } catch {
      return null;
    }
  };
}
