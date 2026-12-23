import { describe, it, expect } from "vitest";
import { isServerFault } from "./serverFault";

// `isServerFault` separates server and network failures from answers about the user's credentials,
// so an outage isn't shown as "wrong email or password".
const res = (status: number) => ({ status } as Response);

describe("isServerFault", () => {
  it("treats 5xx as a server fault", () => {
    expect(isServerFault(res(500))).toBe(true);
    expect(isServerFault(res(502))).toBe(true);
    expect(isServerFault(res(503))).toBe(true);
  });

  it("treats a missing response as a server fault", () => {
    // Network errors reach this as `null` from `.catch(() => null)`.
    expect(isServerFault(null)).toBe(true);
    expect(isServerFault(undefined)).toBe(true);
  });

  it("does not treat 4xx as a server fault", () => {
    expect(isServerFault(res(401))).toBe(false);
    expect(isServerFault(res(403))).toBe(false);
    expect(isServerFault(res(400))).toBe(false);
    expect(isServerFault(res(409))).toBe(false);
    expect(isServerFault(res(429)), "429 is not a server fault").toBe(false);
  });

  it("does not treat 2xx as a server fault", () => {
    expect(isServerFault(res(200))).toBe(false);
    expect(isServerFault(res(204))).toBe(false);
  });
});
