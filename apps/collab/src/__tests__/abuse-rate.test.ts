import { describe, it, expect } from "vitest";
import type IORedis from "ioredis";
import { bumpRateBucket, normalizeRateMax, readConnectCaps, guestConnectRateAllowed } from "../abuse-rate.js";

// In-memory INCR + EXPIRE. Expiry is not simulated because the tests stay within one window.
function fakeValkey(): { client: IORedis; expires: string[] } {
  const counts = new Map<string, number>();
  const expires: string[] = [];
  const client = {
    incr: async (key: string) => {
      const n = (counts.get(key) ?? 0) + 1;
      counts.set(key, n);
      return n;
    },
    expire: async (key: string) => {
      expires.push(key);
      return 1;
    },
  } as unknown as IORedis;
  return { client, expires };
}

const poisoned = { incr: () => { throw new Error("valkey must not be touched"); } } as unknown as IORedis;

describe("bumpRateBucket (collab copy of the server bucket)", () => {
  it("allows up to max within the window, then rejects", async () => {
    const { client } = fakeValkey();
    expect(await bumpRateBucket(client, "k", 2, 60)).toBe(true);
    expect(await bumpRateBucket(client, "k", 2, 60)).toBe(true);
    expect(await bumpRateBucket(client, "k", 2, 60)).toBe(false);
  });

  it("sets the window expiry exactly once (first hit)", async () => {
    const { client, expires } = fakeValkey();
    await bumpRateBucket(client, "k", 5, 60);
    await bumpRateBucket(client, "k", 5, 60);
    expect(expires).toEqual(["k"]);
  });

  it("does no Valkey I/O for an unlimited bucket", async () => {
    await expect(bumpRateBucket(poisoned, "k", Infinity, 60)).resolves.toBe(true);
  });
});

describe("normalizeRateMax", () => {
  it("treats null, 0 and negative as unlimited and keeps a positive cap", () => {
    expect(normalizeRateMax(null)).toBe(Infinity);
    expect(normalizeRateMax(undefined)).toBe(Infinity);
    expect(normalizeRateMax(0)).toBe(Infinity);
    expect(normalizeRateMax(-1)).toBe(Infinity);
    expect(normalizeRateMax(3)).toBe(3);
  });
});

describe("guestConnectRateAllowed (connect caps)", () => {
  const id = (anon?: string) => ({ tenantId: "tenant_dev", shareLinkId: "link1", anonId: anon });

  it("unlimited caps never touch Valkey", async () => {
    await expect(guestConnectRateAllowed(poisoned, { linkMax: Infinity, sessionMax: Infinity }, id("anon:aaaaaaaaaaaa"))).resolves.toBe(true);
  });

  it("limits one flooding guest without affecting a co-editor on the same link", async () => {
    const { client } = fakeValkey();
    const caps = { linkMax: Infinity, sessionMax: 2 };
    expect(await guestConnectRateAllowed(client, caps, id("anon:aaaaaaaaaaaa"))).toBe(true);
    expect(await guestConnectRateAllowed(client, caps, id("anon:aaaaaaaaaaaa"))).toBe(true);
    expect(await guestConnectRateAllowed(client, caps, id("anon:aaaaaaaaaaaa"))).toBe(false); // flooder
    expect(await guestConnectRateAllowed(client, caps, id("anon:bbbbbbbbbbbb"))).toBe(true); // co-editor unaffected
  });

  it("the link bucket limits the link across guests", async () => {
    const { client } = fakeValkey();
    const caps = { linkMax: 2, sessionMax: Infinity };
    expect(await guestConnectRateAllowed(client, caps, id("anon:aaaaaaaaaaaa"))).toBe(true);
    expect(await guestConnectRateAllowed(client, caps, id("anon:bbbbbbbbbbbb"))).toBe(true);
    expect(await guestConnectRateAllowed(client, caps, id("anon:cccccccccccc"))).toBe(false);
  });

  // The budget is keyed on the pseudonym, so a token refresh must keep it (guest-token-refresh.test.ts
  // checks that it does).
  it("keeps an exhausted budget across a re-minted token but not for a new pseudonym", async () => {
    const { client } = fakeValkey();
    const caps = { linkMax: Infinity, sessionMax: 1 };
    const carried = "anon:aaaaaaaaaaaa";
    expect(await guestConnectRateAllowed(client, caps, id(carried))).toBe(true);
    expect(await guestConnectRateAllowed(client, caps, id(carried))).toBe(false);
    // the same session, on its next token
    expect(await guestConnectRateAllowed(client, caps, id(carried))).toBe(false);
    // a new pseudonym starts over
    expect(await guestConnectRateAllowed(client, caps, id("anon:bbbbbbbbbbbb"))).toBe(true);
  });

  it("an older token (no anonId) is still bounded by the link bucket", async () => {
    const { client } = fakeValkey();
    const caps = { linkMax: 1, sessionMax: 1 };
    expect(await guestConnectRateAllowed(client, caps, id(undefined))).toBe(true);
    expect(await guestConnectRateAllowed(client, caps, id(undefined))).toBe(false);
  });
});

describe("readConnectCaps (real DB, RLS-scoped)", () => {
  it("unset knobs (or no settings row) resolve to unlimited", async () => {
    const caps = await readConnectCaps("tenant_dev");
    expect(caps.linkMax).toBe(Infinity);
    expect(caps.sessionMax).toBe(Infinity);
  });
});
