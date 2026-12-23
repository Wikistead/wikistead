import { describe, it, expect } from "vitest";
import {
  selectGuestConnectionsToClose,
  parseRevokeMessage,
  parseRevokeChannelTenant,
  closeRevokedGuestConnections,
  type ConnectionLike,
} from "../revoke.js";

// Choosing which connections to close on a share-link revoke: closing too many disrupts unrelated
// users, closing too few leaves a revoked guest editing.
const conn = (principal: unknown): ConnectionLike => ({ context: { principal: principal as never }, close: () => {} });
const guest = (shareLinkId: string) => conn({ kind: "guest", shareLinkId });
const member = () => conn({ kind: "member", userId: "u" });

describe("selectGuestConnectionsToClose", () => {
  it("selects every guest on the revoked link (multiple guests, one link)", () => {
    const a = guest("L1"), b = guest("L1");
    const sel = selectGuestConnectionsToClose([a, member(), b], "L1");
    expect(sel).toEqual([a, b]); // none missed
  });

  it("never selects a member", () => {
    expect(selectGuestConnectionsToClose([member(), member()], "L1")).toEqual([]);
  });

  it("never selects a guest on a different link", () => {
    const other = guest("L2");
    expect(selectGuestConnectionsToClose([other], "L1")).toEqual([]);
  });

  it("returns [] for an empty shareLinkId", () => {
    expect(selectGuestConnectionsToClose([guest(""), member()], "")).toEqual([]);
  });

  it("tolerates a connection with no context/principal", () => {
    const bare = { close: () => {} } as ConnectionLike;
    const g = guest("L1");
    expect(selectGuestConnectionsToClose([bare, g], "L1")).toEqual([g]);
  });
});

describe("parseRevokeMessage", () => {
  it("parses a valid payload", () => {
    expect(parseRevokeMessage(JSON.stringify({ shareLinkId: "L1" }))).toEqual({ shareLinkId: "L1" });
  });

  it("returns null for malformed JSON", () => {
    expect(parseRevokeMessage("not json")).toBeNull();
  });

  it("returns null when shareLinkId is missing or empty", () => {
    expect(parseRevokeMessage("{}")).toBeNull();
    expect(parseRevokeMessage(JSON.stringify({ shareLinkId: "" }))).toBeNull();
    expect(parseRevokeMessage(JSON.stringify({ shareLinkId: 123 }))).toBeNull();
  });
});

describe("parseRevokeChannelTenant", () => {
  it("reads the tenant from the tenant-wide channel", () => {
    expect(parseRevokeChannelTenant("wks:revoke:t:tenant_dev")).toBe("tenant_dev");
  });

  it("reads the tenant from the legacy per-resource channel", () => {
    expect(parseRevokeChannelTenant("wks:revoke:t:tenant_dev:p:space-1")).toBe("tenant_dev");
  });

  it("returns null for anything else", () => {
    expect(parseRevokeChannelTenant("wks:revoke:")).toBeNull();
    expect(parseRevokeChannelTenant("wks:revoke:garbage")).toBeNull();
    expect(parseRevokeChannelTenant("wks:dict:tenant_dev")).toBeNull();
  });
});

describe("closeRevokedGuestConnections", () => {
  const tracked = (principal: unknown) => {
    const c = { context: { principal: principal as never }, closed: false, close: () => { c.closed = true; } };
    return c;
  };
  const docs = (entries: Record<string, ReturnType<typeof tracked>[]>) =>
    new Map(Object.entries(entries).map(([name, conns]) => [name, { getConnections: () => conns }]));
  const data = JSON.stringify({ shareLinkId: "L1" });

  it("closes the link's guests in every room of the tenant, ephemeral rooms included", () => {
    const a = tracked({ kind: "guest", shareLinkId: "L1" });
    const b = tracked({ kind: "guest", shareLinkId: "L1" });
    const x = tracked({ kind: "guest", shareLinkId: "L1" });
    const closed = closeRevokedGuestConnections(
      docs({ "t:T:p:child-1": [a], "t:T:p:child-2": [b], "t:T:p:child-2:x:anchor": [x] }),
      "wks:revoke:t:T",
      data,
    );
    expect(closed).toEqual([a, b, x]);
    expect([a.closed, b.closed, x.closed]).toEqual([true, true, true]);
  });

  it("never touches another tenant's rooms, members, or other links", () => {
    const otherTenant = tracked({ kind: "guest", shareLinkId: "L1" });
    const member = tracked({ kind: "member", userId: "u" });
    const otherLink = tracked({ kind: "guest", shareLinkId: "L2" });
    const closed = closeRevokedGuestConnections(
      docs({ "t:U:p:page": [otherTenant], "t:T:p:page": [member, otherLink] }),
      "wks:revoke:t:T",
      data,
    );
    expect(closed).toEqual([]);
    expect([otherTenant.closed, member.closed, otherLink.closed]).toEqual([false, false, false]);
  });

  it("does not treat a tenant id that prefixes another as the same tenant", () => {
    const g = tracked({ kind: "guest", shareLinkId: "L1" });
    expect(closeRevokedGuestConnections(docs({ "t:T2:p:page": [g] }), "wks:revoke:t:T", data)).toEqual([]);
  });

  it("drops a malformed channel or payload", () => {
    const g = tracked({ kind: "guest", shareLinkId: "L1" });
    expect(closeRevokedGuestConnections(docs({ "t:T:p:page": [g] }), "wks:revoke:nope", data)).toEqual([]);
    expect(closeRevokedGuestConnections(docs({ "t:T:p:page": [g] }), "wks:revoke:t:T", "{}")).toEqual([]);
    expect(g.closed).toBe(false);
  });
});
