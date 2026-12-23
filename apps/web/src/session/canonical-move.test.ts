// @vitest-environment happy-dom
// The canonical-origin move guards. Each case makes one guard the only thing preventing
// location.replace.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { moveTarget, moveToCanonical, decideMemberMove, memberMoveUndecided, resetCanonicalMoveForTests, PROBE_TIMEOUT_MS } from "./canonical-move";

const SLUG = "https://acme.wikistead.com";
const CANON = "https://wiki.acme.example";
const setUrl = (u: string) => (window as unknown as { happyDOM: { setURL: (u: string) => void } }).happyDOM.setURL(u);

let replace: ReturnType<typeof vi.fn>;
let fetchMock: ReturnType<typeof vi.fn>;

beforeEach(() => {
  resetCanonicalMoveForTests();
  window.sessionStorage.clear();
  setUrl(`${SLUG}/p/abc?x=1#h`);
  replace = vi.fn();
  Object.defineProperty(window.location, "replace", { configurable: true, writable: true, value: replace });
  fetchMock = vi.fn(async () => ({ type: "opaque" }));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const loc = (u: string) => new URL(u) as unknown as Location;

describe("moveTarget (pure)", () => {
  it("replays path, query and hash verbatim onto the announced origin", () => {
    expect(moveTarget(CANON, loc(`${SLUG}/p/abc?x=1#h`))).toBe(`${CANON}/p/abc?x=1#h`);
  });
  it("stays without an announcement, on the origin, on a local host, or for a bad origin", () => {
    expect(moveTarget(null, loc(`${SLUG}/`))).toBeNull();
    expect(moveTarget(undefined, loc(`${SLUG}/`))).toBeNull();
    expect(moveTarget(CANON, loc(`${CANON}/p/x`))).toBeNull();
    expect(moveTarget(CANON, loc("http://acme.localhost:5173/"))).toBeNull();
    expect(moveTarget(CANON, loc("http://127.0.0.1:5173/"))).toBeNull();
    expect(moveTarget("http://wiki.acme.example", loc(`${SLUG}/`))).toBeNull();
    expect(moveTarget("not a url", loc(`${SLUG}/`))).toBeNull();
  });
  it("uses only the announced origin, ignoring any path or credentials", () => {
    expect(moveTarget("https://u:p@wiki.acme.example/evil?x", loc(`${SLUG}/p/a`))).toBe("https://wiki.acme.example/p/a");
  });
});

describe("moveToCanonical", () => {
  it("probes the origin root without credentials, then replaces with the exact address", async () => {
    expect(await moveToCanonical(CANON)).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe(`${CANON}/`);
    expect(init.mode).toBe("no-cors");
    expect(init.credentials).toBe("omit");
    expect(replace).toHaveBeenCalledTimes(1);
    expect(replace).toHaveBeenCalledWith(`${CANON}/p/abc?x=1#h`);
  });

  it("stays on a failed probe and does not set the marker", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await moveToCanonical(CANON)).toBe(false);
    expect(replace).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem("wks.canonicalMoved")).toBeNull();
  });

  it("stays when the probe times out", async () => {
    vi.useFakeTimers();
    fetchMock.mockImplementationOnce((_u: string, init: RequestInit) => new Promise((_r, rej) => {
      init.signal!.addEventListener("abort", () => rej(new DOMException("aborted", "AbortError")));
    }));
    const p = moveToCanonical(CANON);
    await vi.advanceTimersByTimeAsync(PROBE_TIMEOUT_MS + 1);
    expect(await p).toBe(false);
    expect(replace).not.toHaveBeenCalled();
  });

  it("moves at most once per tab, using the session marker", async () => {
    expect(await moveToCanonical(CANON)).toBe(true);
    expect(window.sessionStorage.getItem("wks.canonicalMoved")).not.toBeNull();
    expect(await moveToCanonical(CANON)).toBe(false);
    expect(replace).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(1); // the second one did not even probe
  });

  // Storage that refuses reads or writes must not cause a redirect loop.
  it.each([
    ["cannot be read", { getItem: () => { throw new Error("blocked"); }, setItem: () => undefined }],
    ["cannot be written", { getItem: () => null, setItem: () => { throw new Error("blocked"); } }],
  ])("does not move when storage %s", async (_n, store) => {
    const real = Object.getOwnPropertyDescriptor(window, "sessionStorage");
    Object.defineProperty(window, "sessionStorage", { configurable: true, get: () => store });
    try {
      expect(await moveToCanonical(CANON)).toBe(false);
      expect(replace).not.toHaveBeenCalled();
    } finally {
      if (real) Object.defineProperty(window, "sessionStorage", real);
      else delete (window as unknown as Record<string, unknown>).sessionStorage;
    }
  });

  it("never moves from inside a frame", async () => {
    const top = window.top;
    Object.defineProperty(window, "top", { configurable: true, value: {} });
    try {
      expect(await moveToCanonical(CANON)).toBe(false);
      expect(replace).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      Object.defineProperty(window, "top", { configurable: true, value: top });
    }
  });

  it("does not move when the caller stops being eligible while the probe is in flight", async () => {
    let eligible = true;
    fetchMock.mockImplementationOnce(async () => { eligible = false; return { type: "opaque" }; });
    expect(await moveToCanonical(CANON, () => eligible)).toBe(false);
    expect(replace).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem("wks.canonicalMoved")).toBeNull();
  });

  it("does not probe on the announced host, without an announcement, or on a local host", async () => {
    setUrl(`${CANON}/p/abc`);
    expect(await moveToCanonical(CANON)).toBe(false);
    setUrl(`${SLUG}/`);
    expect(await moveToCanonical(null)).toBe(false);
    setUrl("http://acme.localhost:5173/");
    expect(await moveToCanonical(CANON)).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(replace).not.toHaveBeenCalled();
  });
});

describe("member move decision", () => {
  it("is made once per page load, and a later announcement moves nothing", async () => {
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    expect(await decideMemberMove(CANON)).toBe(false);
    expect(await decideMemberMove("https://other.example")).toBe(false);
    expect(replace).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("holds the loader only while deciding, and releases it on stay", async () => {
    expect(memberMoveUndecided(null)).toBe(false);
    expect(memberMoveUndecided(CANON)).toBe(true);
    fetchMock.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await decideMemberMove(CANON);
    expect(memberMoveUndecided(CANON)).toBe(false);
  });
});
