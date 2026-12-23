// Invite address validation (the browser's own check does not run, since the invite is sent by click).
import { describe, it, expect } from "vitest";
import { isPlausibleInviteEmail } from "./invite-email-format";

describe("isPlausibleInviteEmail", () => {
  it("accepts an ordinary address", () => {
    expect(isPlausibleInviteEmail("name@example.com")).toBe(true);
  });

  it("accepts a subdomain and a plus-tag", () => {
    expect(isPlausibleInviteEmail("first.last+tag@mail.example.co.uk")).toBe(true);
  });

  it("rejects a bare word with no @ at all", () => {
    expect(isPlausibleInviteEmail("abc")).toBe(false);
  });

  it("rejects an empty string", () => {
    expect(isPlausibleInviteEmail("")).toBe(false);
  });

  it("rejects a missing local part", () => {
    expect(isPlausibleInviteEmail("@example.com")).toBe(false);
  });

  it("rejects a missing domain", () => {
    expect(isPlausibleInviteEmail("name@")).toBe(false);
  });

  it("rejects a domain with no dot", () => {
    expect(isPlausibleInviteEmail("name@localhost")).toBe(false);
  });

  it("rejects a domain that starts or ends with a dot", () => {
    expect(isPlausibleInviteEmail("name@.com")).toBe(false);
    expect(isPlausibleInviteEmail("name@example.")).toBe(false);
  });

  it("rejects more than one @", () => {
    expect(isPlausibleInviteEmail("name@middle@example.com")).toBe(false);
  });

  it("rejects any whitespace", () => {
    expect(isPlausibleInviteEmail("na me@example.com")).toBe(false);
    expect(isPlausibleInviteEmail("name@exa mple.com")).toBe(false);
  });
});
