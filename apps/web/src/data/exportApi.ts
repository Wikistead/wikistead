// Export and import client. Downloads are fetched (a plain link cannot send the bearer) and saved from the
// blob under the server's filename.
const API_URL = (import.meta as any).env?.VITE_API_URL ?? "/api";

// Fetch and save a download. Returns the HTTP status (0 = network error) so callers can word a 413.
async function fetchToDownload(token: string, url: string, body?: unknown): Promise<number> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      credentials: "include",
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
  } catch { return 0; }
  if (!res.ok) return res.status;
  const blob = await res.blob();
  const cd = res.headers.get("content-disposition") ?? "";
  const m = /filename\*=UTF-8''([^;]+)/.exec(cd);
  const filename = m ? decodeURIComponent(m[1]!) : "export";
  const objectUrl = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = objectUrl;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(objectUrl);
  return res.status;
}

// SAML SP metadata for the IdP, built from the same values the SAML screen shows.
export async function downloadSamlSpMetadata(token: string, sp: { spEntityId: string; acsUrl: string }): Promise<boolean> {
  const qs = new URLSearchParams({ spEntityId: sp.spEntityId, acsUrl: sp.acsUrl });
  return (await fetchToDownload(token, `${API_URL}/admin/saml/sp-metadata?${qs}`)) === 200;
}

// "html" is a single page's published HTML, and "md" is the Markdown export of the subtree with images.
export async function downloadPageExport(token: string, pageId: string, format: "md" | "html" = "md"): Promise<boolean> {
  const path = format === "html" ? "export.html" : "export";
  const status = await fetchToDownload(token, `${API_URL}/pages/${encodeURIComponent(pageId)}/${path}`);
  return status >= 200 && status < 300;
}

// Space and workspace Markdown ZIP exports. The server filters by view permission, so any member may use them.
export function downloadSpaceExport(token: string, spaceId: string): Promise<number> {
  return fetchToDownload(token, `${API_URL}/spaces/${encodeURIComponent(spaceId)}/export`);
}
export function downloadTenantExport(token: string): Promise<number> {
  return fetchToDownload(token, `${API_URL}/export`);
}

// The user's own data export, built in the background. 404 means it expired or was never built.
export function downloadMyDataExport(token: string): Promise<number> {
  return fetchToDownload(token, `${API_URL}/me/data-export/download`);
}

// Export selected pages. The server omits pages the caller cannot view, without revealing they exist.
export function downloadSelectionExport(token: string, spaceId: string, pageIds: string[]): Promise<number> {
  return fetchToDownload(token, `${API_URL}/spaces/${encodeURIComponent(spaceId)}/pages/bulk-export`, { pageIds });
}

// Import into a space (requires `edit`). The result is either a report or a queued import id (202).
export interface ImportDegradation {
  node: string; // the node's title or directory
  // The screen words this from `code` and `params`, with `what`/`detail` as the English fallback.
  code?: string;
  params?: Record<string, string | number>;
  what: string; // what did not survive, in English
  detail?: string;
}
export interface ImportReport {
  // Screens list each degradation besides the count.
  degraded: ImportDegradation[];
  pagesCreated: number;
  emptyPagesCreated: number;
  attachmentsImported: number;
  attachmentsSkipped: { name: string; reason: string }[];
  deadCrossLinks: number;
  published: number;
  lossyTitles: boolean;
}
export type ImportStart =
  | { kind: "report"; report: ImportReport }
  | { kind: "queued"; importId: string; nodesTotal: number }
  // 409: another import is running. `running` is null if it finished before the body was read.
  | { kind: "busy"; running: RunningImport | null }
  // `code` is the server's problem code (`unsupported_type`, `file_too_large`, ...).
  | { kind: "error"; status: number; code?: string; limitBytes?: number };

/** What a 409 says about the import already in flight (server: `spaces.ts`). */
export interface RunningImport { id: string; status: string; nodesDone: number; nodesTotal: number }

// Mirrors the server's IMPORT_MAX_ARCHIVE_BYTES default, to fail fast. The server enforces its own limit.
export const IMPORT_MAX_ARCHIVE_BYTES = 200 * 1024 * 1024;

// Single files are accepted too. The server decides the kind from content, and the name is only used to
// reject early. Limits mirror the server's defaults.
export type ImportFileKind = "zip" | "markdown" | "html" | "docx" | "legacyDoc" | "unsupported";
export const IMPORT_MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;
export const IMPORT_MAX_DOCX_BYTES = 50 * 1024 * 1024;
export const IMPORT_ACCEPT = [
  ".zip", ".md", ".markdown", ".txt", ".html", ".htm", ".docx",
  "application/zip", "text/markdown", "text/plain", "text/html",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
].join(",");

export function importFileKind(name: string): ImportFileKind {
  if (/\.zip$/i.test(name)) return "zip";
  if (/\.(md|markdown|txt)$/i.test(name)) return "markdown";
  if (/\.html?$/i.test(name)) return "html";
  if (/\.docx$/i.test(name)) return "docx";
  if (/\.doc$/i.test(name)) return "legacyDoc";
  return "unsupported";
}

/** The size a file of this kind may be, or null for a kind the importer does not read. */
export function importFileLimit(kind: ImportFileKind): number | null {
  switch (kind) {
    case "zip": return IMPORT_MAX_ARCHIVE_BYTES;
    case "markdown": case "html": return IMPORT_MAX_TEXT_FILE_BYTES;
    case "docx": return IMPORT_MAX_DOCX_BYTES;
    default: return null;
  }
}

/** A problem body's code and size limit, when the server sent one. */
async function problemOf(res: Response): Promise<{ code?: string; limitBytes?: number }> {
  const b = (await res.json().catch(() => null)) as { code?: unknown; limitBytes?: unknown } | null;
  return {
    ...(typeof b?.code === "string" ? { code: b.code } : {}),
    ...(typeof b?.limitBytes === "number" ? { limitBytes: b.limitBytes } : {}),
  };
}

// The file goes straight to object storage, so proxy body limits do not cap imports: get a signed
// destination, PUT, confirm. The import then runs as a background job.
export async function importSpaceArchive(
  token: string,
  spaceId: string,
  file: File,
  opts: { publish?: boolean; parentPageId?: string | null } = {},
): Promise<ImportStart> {
  const auth: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  const base = `${API_URL}/spaces/${encodeURIComponent(spaceId)}`;

  let issued: Response;
  try {
    issued = await fetch(`${base}/imports/uploads`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", ...auth },
      body: JSON.stringify({
        sizeBytes: file.size,
        fileName: file.name,
        publish: opts.publish === true,
        ...(opts.parentPageId ? { parentPageId: opts.parentPageId } : {}),
      }),
    });
  } catch { return { kind: "error", status: 0 }; }
  if (!issued.ok) return { kind: "error", status: issued.status, ...(await problemOf(issued)) };
  const { importId, uploadUrl } = (await issued.json()) as { importId: string; uploadUrl: string };

  // No credentials: the signature is in the URL. The server sweeps abandoned destinations.
  try {
    const put = await fetch(uploadUrl, { method: "PUT", body: file, headers: { "Content-Type": "application/octet-stream" } });
    if (!put.ok) return { kind: "error", status: put.status };
  } catch { return { kind: "error", status: 0 }; }

  let confirmed: Response;
  try {
    confirmed = await fetch(`${base}/imports/${encodeURIComponent(importId)}/confirm`, {
      method: "POST",
      credentials: "include",
      headers: { "content-type": "application/json", ...auth },
      body: "{}",
    });
  } catch { return { kind: "error", status: 0 }; }
  if (confirmed.status === 202) return { kind: "queued", importId, nodesTotal: 0 };
  if (confirmed.status === 409) {
    // A 409 with `running` (or an unreadable body) means another import is running. A parsed body without
    // it means the archive has not arrived.
    let parsed = true;
    const b = (await confirmed.json().catch(() => { parsed = false; return null; })) as { running?: RunningImport | null } | null;
    if (!parsed || (b && "running" in b)) return { kind: "busy", running: b?.running ?? null };
    return { kind: "error", status: 409 };
  }
  return { kind: "error", status: confirmed.status, ...(await problemOf(confirmed)) };
}

// The import job. The screen keeps the id in the URL so the report survives a reload.
export interface ImportStatusRow {
  id: string;
  status: "awaiting_upload" | "queued" | "running" | "done" | "failed";
  nodesTotal: number;
  nodesDone: number;
  report: ImportReport | null;
  error: string | null;
  /** The stable code of a failed run (`docx_unreadable`, `conversion_timed_out`, ...). */
  errorCode?: string | null;
}

// Print the server's HTML export from a hidden iframe, since the live editor only renders the visible
// viewport. Returns false (e.g. unpublished page) so the caller can print the live surface instead.
export async function printPageHtml(token: string, pageId: string): Promise<boolean> {
  const res = await fetch(`${API_URL}/pages/${encodeURIComponent(pageId)}/export.html`, {
    credentials: "include",
    headers: token ? { Authorization: `Bearer ${token}` } : {},
  });
  if (!res.ok) return false;
  const html = await res.text();
  const iframe = document.createElement("iframe");
  iframe.setAttribute("aria-hidden", "true");
  iframe.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden;";
  document.body.appendChild(iframe);
  const remove = () => { if (iframe.parentNode) iframe.remove(); };
  await new Promise<void>((resolve) => {
    iframe.addEventListener("load", () => resolve(), { once: true });
    iframe.srcdoc = html;
  });
  const win = iframe.contentWindow;
  if (!win) { remove(); return false; }
  // Remove the frame after printing. The timeout covers browsers that never fire afterprint.
  win.addEventListener("afterprint", () => setTimeout(remove, 0), { once: true });
  win.focus();
  win.print();
  setTimeout(remove, 60_000);
  return true;
}
