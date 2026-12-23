import type { Bearer } from "../data/apiClient";

const API_URL = (import.meta as { env?: { VITE_API_URL?: string } }).env?.VITE_API_URL ?? "/api";

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;
export type EmbedFrameabilityChecker = (url: string) => Promise<"embeddable" | "refused">;

// Macros never fetch, so the host asks the frameability route (which re-checks view and allowlist).
// Failures degrade to "embeddable": a false refusal would replace a working embed with text.
export function makeEmbedFrameabilityChecker(bearer: Bearer, hostPageId: string, fetcher: Fetcher = fetch): EmbedFrameabilityChecker {
  return async (url) => {
    try {
      const token = typeof bearer === "function" ? bearer() : bearer;
      const res = await fetcher(
        `${API_URL}/pages/${encodeURIComponent(hostPageId)}/embed/frameability?url=${encodeURIComponent(url)}`,
        { credentials: "include", headers: token ? { Authorization: `Bearer ${token}` } : {} },
      );
      if (res.status !== 200) return "embeddable"; // never a false refusal
      const data = (await res.json()) as { verdict?: unknown };
      return data.verdict === "refused" ? "refused" : "embeddable";
    } catch {
      return "embeddable"; // network failure
    }
  };
}
