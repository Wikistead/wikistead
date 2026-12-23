// Import client: direct upload (issue, PUT, confirm), error statuses, and 409 handling.
import { describe, it, expect, vi, afterEach } from "vitest";
import { importSpaceArchive, IMPORT_MAX_ARCHIVE_BYTES, importFileKind, importFileLimit } from "./exportApi";

const file = { name: "vault.zip", size: 4, type: "application/zip" } as unknown as File;
const DEST = "https://store.example/imports/t/abc.zip?X-Amz-Signature=x";

type Step = { status: number; body?: unknown; throws?: boolean; badJson?: boolean };
interface Calls { url: string; method: string; body: unknown; headers: Record<string, string> }

/** A fetch that answers by step: issue (POST …/imports/uploads), PUT (the destination), confirm (POST …/confirm). */
function serve(steps: { issue?: Step; put?: Step; confirm?: Step }) {
  const calls: Calls[] = [];
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body, headers: (init.headers ?? {}) as Record<string, string> });
    const step = url === DEST ? steps.put : url.endsWith("/imports/uploads") ? steps.issue : steps.confirm;
    if (!step || step.throws) throw new Error("offline");
    return {
      status: step.status,
      ok: step.status >= 200 && step.status < 300,
      json: async () => { if (step.badJson) throw new SyntaxError("not json"); return step.body; },
    };
  }));
  return calls;
}
const happy = { issue: { status: 201, body: { importId: "imp_1", uploadUrl: DEST } }, put: { status: 200 }, confirm: { status: 202, body: { importId: "imp_1", status: "queued" } } };

afterEach(() => vi.unstubAllGlobals());

describe("direct archive upload", () => {
  it("runs issue, PUT and confirm in order against the right URLs", async () => {
    const calls = serve(happy);
    const res = await importSpaceArchive("tok", "sp 1", file, { publish: true, parentPageId: "p9" });
    expect(res).toEqual({ kind: "queued", importId: "imp_1", nodesTotal: 0 });
    expect(calls.map((c) => `${c.method} ${c.url.replace(/^.*\/spaces\//, "/spaces/")}`)).toEqual([
      "POST /spaces/sp%201/imports/uploads",
      `PUT ${DEST}`,
      "POST /spaces/sp%201/imports/imp_1/confirm",
    ]);
    expect(JSON.parse(calls[0]!.body as string), "the issue request declares the size and the choices, not the bytes").toEqual({ sizeBytes: 4, fileName: "vault.zip", publish: true, parentPageId: "p9" });
    expect(calls[1]!.body, "the PUT body is the file itself").toBe(file);
    expect(calls[1]!.headers["Content-Type"]).toBe("application/octet-stream");
    expect(calls[0]!.headers.Authorization, "the app's own calls carry the token").toBe("Bearer tok");
    expect(calls[1]!.headers.Authorization, "the signed storage URL never gets the app's token").toBeUndefined();
  });

  it("never puts the zip into a request body", async () => {
    const calls = serve(happy);
    await importSpaceArchive("tok", "sp1", file);
    for (const c of calls) expect(String(c.body ?? ""), `${c.method} ${c.url}`).not.toContain("zipBase64");
  });

  it("does not confirm after a failed PUT", async () => {
    const calls = serve({ ...happy, put: { status: 403 } });
    expect(await importSpaceArchive("tok", "sp1", file)).toEqual({ kind: "error", status: 403 });
    expect(calls.some((c) => c.url.endsWith("/confirm"))).toBe(false);
  });

  it("stops before uploading when the destination is refused", async () => {
    for (const status of [400, 403, 413, 429]) {
      const calls = serve({ ...happy, issue: { status, body: { error: "no" } } });
      expect(await importSpaceArchive("tok", "sp1", file)).toEqual({ kind: "error", status });
      expect(calls.length, `status ${status}: nothing after the issue`).toBe(1);
    }
  });

  it("returns an error on a network failure at any step", async () => {
    for (const broken of ["issue", "put", "confirm"] as const) {
      serve({ ...happy, [broken]: { status: 0, throws: true } });
      expect(await importSpaceArchive("tok", "sp1", file), broken).toEqual({ kind: "error", status: 0 });
    }
  });

  it("keeps the status of a confirm refusal", async () => {
    for (const status of [400, 403, 404, 413]) {
      serve({ ...happy, confirm: { status, body: { error: "no" } } });
      expect(await importSpaceArchive("tok", "sp1", file)).toEqual({ kind: "error", status });
    }
  });
});

describe("409 at confirm", () => {
  it("hands back the import that is already running", async () => {
    serve({ ...happy, confirm: { status: 409, body: { error: "already running", running: { id: "imp_9", status: "running", nodesDone: 12, nodesTotal: 900 } } } });
    const res = await importSpaceArchive("tok", "sp1", file);
    expect(res.kind).toBe("busy");
    if (res.kind === "busy") expect(res.running).toMatchObject({ id: "imp_9", nodesDone: 12 });
  });

  it("is busy with `running` null when the running import already finished", async () => {
    serve({ ...happy, confirm: { status: 409, body: { error: "already running", running: null } } });
    expect(await importSpaceArchive("tok", "sp1", file)).toEqual({ kind: "busy", running: null });
  });

  it("is busy when the body is not JSON", async () => {
    serve({ ...happy, confirm: { status: 409, badJson: true } });
    expect(await importSpaceArchive("tok", "sp1", file)).toEqual({ kind: "busy", running: null });
  });

  it("is an error when no running import is named", async () => {
    serve({ ...happy, confirm: { status: 409, body: { error: "the archive has not been uploaded yet" } } });
    expect(await importSpaceArchive("tok", "sp1", file)).toEqual({ kind: "error", status: 409 });
  });
});

describe("client-side size limit", () => {
  it("matches the server's 200 MiB archive limit", () => {
    expect(IMPORT_MAX_ARCHIVE_BYTES).toBe(200 * 1024 * 1024);
  });
});

describe("single files and problem codes", () => {
  it("sends the file name to the issue step", async () => {
    const calls = serve(happy);
    const doc = { name: "Minutes.docx", size: 9, type: "" } as unknown as File;
    await importSpaceArchive("tok", "sp1", doc);
    expect(JSON.parse(calls[0]!.body as string)).toMatchObject({ fileName: "Minutes.docx", sizeBytes: 9 });
  });

  it("returns the problem code and size limit of a refusal", async () => {
    serve({ ...happy, issue: { status: 413, body: { code: "file_too_large", limitBytes: 10485760, error: "too large" } } });
    expect(await importSpaceArchive("tok", "sp1", file)).toEqual({ kind: "error", status: 413, code: "file_too_large", limitBytes: 10485760 });
    serve({ ...happy, issue: { status: 400, body: { code: "legacy_doc" } } });
    expect(await importSpaceArchive("tok", "sp1", file)).toEqual({ kind: "error", status: 400, code: "legacy_doc" });
  });

  it("derives the kind and limit from the file name", () => {
    expect(["a.zip", "a.md", "a.markdown", "a.TXT", "a.html", "a.htm", "a.docx", "a.doc", "a.pdf"].map(importFileKind))
      .toEqual(["zip", "markdown", "markdown", "markdown", "html", "html", "docx", "legacyDoc", "unsupported"]);
    expect(importFileLimit("markdown")).toBe(10 * 1024 * 1024);
    expect(importFileLimit("docx")).toBe(50 * 1024 * 1024);
    expect(importFileLimit("legacyDoc")).toBeNull();
  });
});
