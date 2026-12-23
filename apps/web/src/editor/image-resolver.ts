import { apiFetch, assetUrl, type Bearer, bearerValue} from "../data/apiClient";
import type { ImageResolver } from "./live-preview/decorations";

// Resolves a wks-attachment id to a presigned URL with a small TTL cache. The endpoint checks `view`
// on every call. `refresh` bypasses the cache when an expired URL fails.
export function makeImageResolver(token: Bearer): ImageResolver {
  const cache = new Map<string, { url: string; exp: number }>();
  return async (id, opts) => {
    const now = Date.now();
    const hit = cache.get(id);
    if (!opts?.refresh && hit && hit.exp > now) return hit.url;
    const res = await apiFetch<{ downloadUrl: string; expiresAt: string }>(
      `/attachments/${encodeURIComponent(id)}/download`,
      token,
    ).catch(() => null);
    if (!res) {
      cache.delete(id);
      return null;
    }
    // Expire a little early to avoid a stale hit.
    cache.set(id, { url: res.downloadUrl, exp: Date.parse(res.expiresAt) - 5_000 });
    return res.downloadUrl;
  };
}

// Anonymous public pages: the /public endpoint 404s unless the page is published and public.
export function makePublicImageResolver(): ImageResolver {
  const cache = new Map<string, { url: string; exp: number }>();
  return async (id, opts) => {
    const now = Date.now();
    const hit = cache.get(id);
    if (!opts?.refresh && hit && hit.exp > now) return hit.url;
    try {
      const res = await fetch(assetUrl(`/public/attachments/${encodeURIComponent(id)}/download`));
      if (!res.ok) { cache.delete(id); return null; }
      const body = (await res.json()) as { downloadUrl: string; expiresAt: string };
      cache.set(id, { url: body.downloadUrl, exp: Date.parse(body.expiresAt) - 5_000 });
      return body.downloadUrl;
    } catch {
      cache.delete(id);
      return null;
    }
  };
}
