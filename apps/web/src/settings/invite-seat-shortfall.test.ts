// Seat-shortfall arithmetic for the invite screen. It only decides whether the top-up panel is
// offered, and the server computes the real limit and charge.
import { describe, it, expect } from "vitest";
import { computeInviteSeatShortfall, computePendingInviteSeatDemand } from "./invite-seat-shortfall";

describe("computeInviteSeatShortfall", () => {
  it("returns null when this deployment runs no billing (seats === null)", () => {
    expect(computeInviteSeatShortfall(null, 0)).toBeNull();
  });

  it("returns null when the seat quantity or member count is not yet known", () => {
    expect(computeInviteSeatShortfall({ seatQuantity: null, billableMemberCount: 3 }, 0)).toBeNull();
    expect(computeInviteSeatShortfall({ seatQuantity: 5, billableMemberCount: null }, 0)).toBeNull();
  });

  it("shortfall is 0 when there is already room for one more invite", () => {
    // 3 active + 0 pending + 1 new = 4, seatQuantity is 5 → room to spare.
    const r = computeInviteSeatShortfall({ seatQuantity: 5, billableMemberCount: 3 }, 0);
    expect(r).toEqual({ neededQuantity: 5, shortfall: 0 });
  });

  it("shortfall is 0 when the new invite fills the last seat", () => {
    const r = computeInviteSeatShortfall({ seatQuantity: 5, billableMemberCount: 4 }, 0);
    expect(r).toEqual({ neededQuantity: 5, shortfall: 0 });
  });

  it("asks for one more seat when the new invite would exceed the paid quantity", () => {
    // 5 active + 0 pending + 1 new = 6 > 5 seats → short by 1.
    const r = computeInviteSeatShortfall({ seatQuantity: 5, billableMemberCount: 5 }, 0);
    expect(r).toEqual({ neededQuantity: 6, shortfall: 1 });
  });

  it("counts pending invites toward the reserved total, not just active members", () => {
    // 3 active + 2 pending + 1 new = 6 > 5 seats → short by 1, even though active members alone fit.
    const r = computeInviteSeatShortfall({ seatQuantity: 5, billableMemberCount: 3 }, 2);
    expect(r).toEqual({ neededQuantity: 6, shortfall: 1 });
  });

  it("never asks for less than the current quantity when already over (after a downgrade)", () => {
    // 8 active on a 5-seat plan: asks for max(5, 8+0+1) = 9.
    const r = computeInviteSeatShortfall({ seatQuantity: 5, billableMemberCount: 8 }, 0);
    expect(r!.neededQuantity).toBeGreaterThanOrEqual(5);
    expect(r).toEqual({ neededQuantity: 9, shortfall: 4 });
  });
});

// The pending-invites notice counts only existing invites, without the +1 for a new one.
describe("computePendingInviteSeatDemand", () => {
  it("null when there is no billing on this deployment", () => {
    expect(computePendingInviteSeatDemand(null, 3)).toBeNull();
  });

  it("null when there are no pending invites at all, even if the tenant is already over cap", () => {
    expect(computePendingInviteSeatDemand({ seatQuantity: 5, billableMemberCount: 8 }, 0)).toBeNull();
  });

  it("null when pending invites fit within the current seat quantity", () => {
    // 3 active + 2 pending = 5, exactly the seat quantity, so no additional seats needed.
    expect(computePendingInviteSeatDemand({ seatQuantity: 5, billableMemberCount: 3 }, 2)).toBeNull();
  });

  it("reports the additional seats needed if every pending invite is accepted", () => {
    // 4 active + 3 pending = 7 > 5 seats → 2 more seats would be needed.
    expect(computePendingInviteSeatDemand({ seatQuantity: 5, billableMemberCount: 4 }, 3)).toEqual({ additionalSeats: 2 });
  });
});
