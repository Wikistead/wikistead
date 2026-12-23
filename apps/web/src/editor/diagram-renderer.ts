import type { DiagramRenderer } from "./live-preview/decorations";
import { type Bearer, bearerValue } from "../data/apiClient";

const API_URL = (import.meta as any).env?.VITE_API_URL ?? "/api";

type Fetcher = (url: string, init: RequestInit) => Promise<Response>;

// Macros never fetch, so the host POSTs the fence source to an authz-gated render endpoint. Failures
// degrade to the source. Only the URL differs between page, public and template previews.
function makeRenderer(url: string, token: Bearer, fetcher: Fetcher): DiagramRenderer {
  return async (lang, source, theme) => {
    if (lang !== "plantuml") return null; // only plantuml is host-rendered
    if (!source.trim()) return null; // empty fence: the placeholder shows
    try {
      const res = await fetcher(url, {
        method: "POST",
        credentials: "include",
        headers: (() => { const t = bearerValue(token); return { "content-type": "application/json", ...(t ? { Authorization: `Bearer ${t}` } : {}) }; })(),
        // The theme picks a dark `!theme` server-side and is in the widget's eq() key.
        body: JSON.stringify({ source, theme }),
      });
      // 204: not configured. 422: invalid diagram. 503: renderer down. Other statuses are access answers
      // and just degrade.
      if (res.status === 204) return { ok: false, reason: "degrade" };
      if (res.status === 422) return { ok: false, reason: "invalid" };
      if (res.status === 503) return { ok: false, reason: "unavailable" };
      if (res.status !== 200) return { ok: false, reason: "degrade" };
      if (!(res.headers.get("content-type") ?? "").startsWith("image/")) return { ok: false, reason: "degrade" }; // raster only
      return { ok: true, blob: await res.blob() };
    } catch {
      return { ok: false, reason: "unavailable" }; // network failure
    }
  };
}

export function makeDiagramRenderer(token: Bearer, pageId: string, fetcher: Fetcher = fetch): DiagramRenderer {
  return makeRenderer(`${API_URL}/pages/${encodeURIComponent(pageId)}/plantuml/render`, token, fetcher);
}

// Anonymous public pages, no token. The /public endpoint checks publication and source ownership,
// and rate limits.
export function makePublicDiagramRenderer(pageId: string, fetcher: Fetcher = fetch): DiagramRenderer {
  return makeRenderer(`${API_URL}/public/pages/${encodeURIComponent(pageId)}/plantuml/render`, "", fetcher);
}

// Template previews, same contract.
export function makeTemplateDiagramRenderer(token: string, templateId: string, fetcher: Fetcher = fetch): DiagramRenderer {
  return makeRenderer(`${API_URL}/templates/${encodeURIComponent(templateId)}/plantuml/render`, token, fetcher);
}
