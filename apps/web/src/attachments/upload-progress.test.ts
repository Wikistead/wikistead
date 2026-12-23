// @vitest-environment happy-dom
// Upload progress via XMLHttpRequest: same request and error shapes as the fetch path.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { HttpStatusError } from "../lib/serverFault";
import { uploadAttachment } from "./useAttachments";

const apiFetch = vi.fn();
vi.mock("../data/apiClient", () => ({ apiFetch: (...a: unknown[]) => apiFetch(...a) }));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: null }) }));

interface Sent { method: string; url: string; headers: Record<string, string>; body: unknown }
let sent: Sent[] = [];
let behaviour: (xhr: FakeXhr) => void = () => {};

class FakeXhr {
  upload: { onprogress: ((e: { loaded: number; total: number; lengthComputable: boolean }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  status = 0;
  private req: Sent = { method: "", url: "", headers: {}, body: null };
  open(method: string, url: string) { this.req.method = method; this.req.url = url; }
  setRequestHeader(k: string, v: string) { this.req.headers[k] = v; }
  send(body: unknown) { this.req.body = body; sent.push(this.req); behaviour(this); }
}

const realXhr = globalThis.XMLHttpRequest;
const realFetch = globalThis.fetch;

beforeEach(() => {
  sent = [];
  apiFetch.mockReset();
  apiFetch.mockImplementation(async (path: string) =>
    path.endsWith("/presign") ? { attachmentId: "att1", uploadUrl: "https://s3.example/put", expiresAt: "" } : null);
  (globalThis as { XMLHttpRequest: unknown }).XMLHttpRequest = FakeXhr;
});
afterEach(() => {
  globalThis.XMLHttpRequest = realXhr;
  globalThis.fetch = realFetch;
});

const pdf = () => new File([new Uint8Array(1000)], "r.pdf", { type: "application/pdf" });

describe("uploadAttachment progress", () => {
  it("reports PUT progress and sends the same request the fetch path would", async () => {
    behaviour = (xhr) => {
      xhr.upload.onprogress?.({ loaded: 400, total: 1000, lengthComputable: true });
      xhr.upload.onprogress?.({ loaded: 1000, total: 1000, lengthComputable: true });
      xhr.status = 200;
      xhr.onload?.();
    };
    const seen: [number, number][] = [];
    const res = await uploadAttachment("s1", "p1", null as never, pdf(), (l, t) => seen.push([l, t]));
    expect(res).toEqual({ id: "att1", filename: "r.pdf" });
    expect(seen).toEqual([[400, 1000], [1000, 1000]]);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.method).toBe("PUT");
    expect(sent[0]!.url).toBe("https://s3.example/put");
    expect(sent[0]!.headers["Content-Type"]).toBe("application/pdf");
    expect((sent[0]!.body as ArrayBuffer).byteLength).toBe(1000);
    expect(apiFetch).toHaveBeenCalledWith("/attachments/att1/confirm", null, { method: "POST" });
  });

  it("throws HttpStatusError with the status for a non-2xx PUT", async () => {
    behaviour = (xhr) => { xhr.status = 413; xhr.onload?.(); };
    const err = await uploadAttachment("s1", "p1", null as never, pdf(), () => {}).catch((e) => e);
    expect(err).toBeInstanceOf(HttpStatusError);
    expect((err as HttpStatusError).status).toBe(413);
    expect(apiFetch).not.toHaveBeenCalledWith("/attachments/att1/confirm", null, { method: "POST" });
  });

  it("rejects with a TypeError on transport failure", async () => {
    behaviour = (xhr) => { xhr.onerror?.(); };
    const err = await uploadAttachment("s1", "p1", null as never, pdf(), () => {}).catch((e) => e);
    expect(err).toBeInstanceOf(TypeError);
  });

  it("without a listener the PUT stays on fetch", async () => {
    const fetchSpy = vi.fn(async () => new Response(null, { status: 200 }));
    globalThis.fetch = fetchSpy as never;
    await uploadAttachment("s1", "p1", null as never, pdf());
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(sent).toHaveLength(0);
  });
});
