import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useMutation } from "../data/mutation";
import { apiFetch, type Bearer } from "../data/apiClient";
import { useSession } from "../session/SessionProvider";
import { HttpStatusError } from "../lib/serverFault";

export interface Attachment {
  id: string;
  filename: string;
  contentType: string;
  sizeBytes: number | null;
  createdAt: string;
}
interface Presigned { attachmentId: string; uploadUrl: string; expiresAt: string }

// The page's spaceId, needed for the attachment endpoints. GET /pages/:id requires `view`,
// so this fails closed for pages the user cannot see.
export function usePageMeta(pageId: string) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["page", pageId],
    queryFn: () => apiFetch<{ id: string; spaceId: string; title: string }>(`/pages/${pageId}`, token),
  });
}

// list = FGA `view` on the page (server-enforced).
export function useAttachments(spaceId: string | undefined, pageId: string) {
  const { token } = useSession();
  return useQuery({
    queryKey: ["attachments", pageId],
    queryFn: () => apiFetch<Attachment[]>(`/spaces/${spaceId}/pages/${pageId}/attachments`, token).then((r) => r ?? []),
    enabled: !!spaceId,
  });
}

// Upload: presign (requires `edit`), PUT directly to storage, then confirm. The content-type must
// match the signed one. `spaceId` is null for guests, who use the page-addressed presign route.
export async function uploadAttachment(
  spaceId: string | null,
  pageId: string,
  token: Bearer,
  file: File,
  onProgress?: UploadProgress,
): Promise<{ id: string; filename: string }> {
  const ct = file.type || "application/octet-stream";
  const presignPath = spaceId ? `/spaces/${spaceId}/pages/${pageId}/attachments/presign` : `/pages/${pageId}/attachments/presign`;
  const pres = await apiFetch<Presigned>(presignPath, token, {
    method: "POST",
    body: JSON.stringify({ filename: file.name, contentType: ct }),
  });
  if (!pres) throw new Error("presign failed");
  // Read into memory first: the browser may detach an <input>'s File after the change handler
  // returns, aborting the upload mid-flight.
  const body = await file.arrayBuffer();
  // There is no auto-retry, and the backend GC reclaims orphans. With a progress listener the PUT uses
  // XMLHttpRequest, since fetch has no portable upload progress. The request is otherwise identical.
  const status = onProgress
    ? await putWithProgress(pres.uploadUrl, body, ct, onProgress)
    : await fetch(pres.uploadUrl, { method: "PUT", body, headers: { "Content-Type": ct } }).then((r) => (r.ok ? 200 : r.status));
  if (status < 200 || status >= 300) throw new HttpStatusError(status);
  // confirm reads size via HeadObject (short retry for S3 read-after-write) → confirmed.
  await apiFetch(`/attachments/${pres.attachmentId}/confirm`, token, { method: "POST" });
  return { id: pres.attachmentId, filename: file.name };
}

/** Bytes sent so far and the total, for the PUT to storage. */
export type UploadProgress = (loaded: number, total: number) => void;

// Resolves with the HTTP status. Transport failures reject with a TypeError, matching fetch.
function putWithProgress(url: string, body: ArrayBuffer, contentType: string, onProgress: UploadProgress): Promise<number> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.setRequestHeader("Content-Type", contentType);
    xhr.upload.onprogress = (e) => onProgress(e.loaded, e.lengthComputable ? e.total : body.byteLength);
    xhr.onload = () => resolve(xhr.status);
    xhr.onerror = () => reject(new TypeError("Failed to fetch")); // never shown: classified by its type
    xhr.onabort = () => reject(new TypeError("Failed to fetch")); // never shown: classified by its type
    xhr.send(body);
  });
}

export function useUploadAttachment(spaceId: string | undefined, pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (file: File) => uploadAttachment(spaceId!, pageId, token, file),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["attachments", pageId] }),
  });
}

export function useDeleteAttachment(pageId: string) {
  const { token } = useSession();
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => apiFetch<null>(`/attachments/${id}`, token, { method: "DELETE" }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["attachments", pageId] }),
  });
}

// Fetch a new presigned URL on every click. The URL is a bearer link, so requesting it each time
// re-runs the `view` check and revoked access takes effect immediately.
export async function fetchDownloadUrl(id: string, token: string): Promise<string | null> {
  const r = await apiFetch<{ downloadUrl: string; filename: string }>(`/attachments/${id}/download`, token);
  return r?.downloadUrl ?? null;
}
