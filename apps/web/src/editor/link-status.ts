import type { LinkStatusResolver } from "./live-preview/decorations";
import type { Bearer } from "../data/apiClient";

const API_URL = (import.meta as { env?: { VITE_API_URL?: string } }).env?.VITE_API_URL ?? "/api";

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

// Dead-link overlay: the server returns only the ids the viewer can view. The rest show as dead,
// without saying why. On failure every link stays alive.
export function makeLinkStatusResolver(bearer: Bearer, fetcher: Fetcher = fetch): LinkStatusResolver {
  return async (ids: string[]) => {
    if (!ids.length) return new Set<string>();
    try {
      const res = await fetcher(`${API_URL}/pages/link-status`, {
        method: "POST",
        credentials: "include",
        // Resolved per request: a new resolver identity would rebuild every view on guest token renewal.
        headers: (() => {
          const token = typeof bearer === "function" ? bearer() : bearer;
          return { "content-type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) };
        })(),
        body: JSON.stringify({ ids }),
      });
      if (res.status !== 200) return null; // leave links alive
      const data = (await res.json()) as { viewable?: unknown };
      if (!Array.isArray(data.viewable)) return null; // malformed
      return new Set(data.viewable.filter((x): x is string => typeof x === "string"));
    } catch {
      return null; // never a false dead link
    }
  };
}
