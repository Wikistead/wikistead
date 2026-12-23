// The account menu shows the server's release version, plus the commit for admins. fetchAppVersion runs
// against stubbed responses.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

let adminAnswer: () => Promise<unknown>;
const adminCalls: string[] = [];
vi.mock("../data/apiClient", () => ({
  apiFetch: (path: string) => { adminCalls.push(path); return adminAnswer(); },
  assetUrl: (p: string) => `https://w.example.test/api${p}`,
}));
vi.mock("../session/SessionProvider", () => ({ useSession: () => ({ token: "" }) }));
const { fetchAppVersion } = await import("./app-version");

let healthz: unknown;
beforeEach(() => {
  adminCalls.length = 0;
  healthz = { ok: true, version: "0.2.0" };
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    expect(url).toBe("https://w.example.test/api/healthz");
    return new Response(JSON.stringify(healthz), { status: 200 });
  }));
});

describe("fetchAppVersion", () => {
  it("fetches only the public version for a member", async () => {
    expect(await fetchAppVersion("", false)).toEqual({ version: "0.2.0", commit: null });
    expect(adminCalls).toEqual([]);
  });

  it("an admin gets the version and the commit", async () => {
    adminAnswer = async () => ({ version: "0.2.0", commit: "abcdef123456" });
    expect(await fetchAppVersion("", true)).toEqual({ version: "0.2.0", commit: "abcdef123456" });
    expect(adminCalls).toEqual(["/admin/version"]);
  });

  it("falls back to the public version and hides malformed values", async () => {
    adminAnswer = async () => { throw new Error("403"); };
    expect(await fetchAppVersion("", true)).toEqual({ version: "0.2.0", commit: null });
    adminAnswer = async () => ({ version: "<b>x</b>", commit: "javascript:" });
    healthz = { ok: true, version: "latest" };
    expect(await fetchAppVersion("", true)).toEqual({ version: null, commit: null });
  });
});

describe("the account menu", () => {

  it("has both labels in every locale", () => {
    for (const l of ["de", "en", "es", "fr", "it", "ja", "ko", "nl", "pt-BR", "ru", "uk", "zh-Hans"]) {
      const m = JSON.parse(readFileSync(resolve(import.meta.dirname, `../i18n/locales/${l}.json`), "utf8")).userMenu;
      expect(m.version, l).toContain("{{version}}");
      expect(m.commit, l).toContain("{{commit}}");
    }
  });
});
