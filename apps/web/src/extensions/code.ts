// An extension's code, fetched from the member route (404 when it may not run) and cached per install
// and version. A failed fetch is not cached.
import { apiFetch, type Bearer } from "../data/apiClient";

const cache = new Map<string, Promise<string>>();

export function fetchExtensionCode(token: Bearer, installId: string, version: string): Promise<string> {
  const k = `${installId}@${version}`;
  let p = cache.get(k);
  if (!p) {
    p = apiFetch<{ code: string }>(`/extensions/${encodeURIComponent(installId)}/code`, token).then((r) => {
      if (!r || typeof r.code !== "string") throw new Error("extension code unavailable");
      return r.code;
    });
    p.catch(() => cache.delete(k));
    cache.set(k, p);
  }
  return p;
}
