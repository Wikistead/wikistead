import { assetUrl, type Bearer, bearerValue} from "../data/apiClient";
import { apiFetch } from "../data/apiClient";
import type { AttachmentResolver, AttachmentMeta } from "./live-preview/decorations";

// Resolves [name](wks-attachment:<id>). meta() returns the server-sniffed kind.
// inlineUrl() returns a blob: URL because an <iframe src> can't send an Authorization header.
export function makeAttachmentResolver(token: Bearer): AttachmentResolver {
  const metaCache = new Map<string, { meta: AttachmentMeta; exp: number }>();
  const blobCache = new Map<string, string>(); // kept until unload. Attachment bytes are immutable.
  return {
    async meta(id) {
      const now = Date.now();
      const hit = metaCache.get(id);
      if (hit && hit.exp > now) return hit.meta;
      const res = await apiFetch<{ downloadUrl: string; filename: string; expiresAt: string; sizeBytes: number | null; inlineKind: AttachmentMeta["inlineKind"] }>(
        `/attachments/${encodeURIComponent(id)}/download`,
        token,
      ).catch(() => null);
      if (!res) { metaCache.delete(id); return null; }
      const meta: AttachmentMeta = {
        downloadUrl: res.downloadUrl,
        filename: res.filename,
        sizeBytes: res.sizeBytes ?? null,
        inlineKind: res.inlineKind ?? "none",
      };
      metaCache.set(id, { meta, exp: Date.parse(res.expiresAt) - 5_000 });
      return meta;
    },
    async inlineUrl(id) {
      const hit = blobCache.get(id);
      if (hit) return hit;
      try {
        const res = await fetch(assetUrl(`/attachments/${encodeURIComponent(id)}/inline`), {
          credentials: "include",
          headers: (() => { const t = bearerValue(token); return t ? { Authorization: `Bearer ${t}` } : undefined; })(),
        });
        if (!res.ok) return null; // 415/413/404: show the card without a viewer
        const url = URL.createObjectURL(await res.blob());
        blobCache.set(id, url);
        return url;
      } catch {
        return null;
      }
    },
  };
}
