// @vitest-environment happy-dom
// Capacity-refusal notice for a macro modal's ephemeral room: which reasons trigger it and which
// i18n key guests and members see. Uses happy-dom because the copy comes from the real i18n instance.
import { describe, it, expect, vi } from "vitest";
import { wireCapacityNotice } from "./macro-modal";
import i18n from "../../i18n";

function fakeSession() {
  let cb: ((reason: string | undefined) => void) | undefined;
  return {
    onAuthFailed: (fn: (reason: string | undefined) => void) => { cb = fn; },
    fire: (reason: string | undefined) => cb?.(reason),
  };
}

describe("wireCapacityNotice", () => {
  it("shows the notice when the ephemeral room is refused at the tenant-wide cap", () => {
    const session = fakeSession();
    const showNotice = vi.fn();
    wireCapacityNotice(session, showNotice, false);
    session.fire("tenant_open_document_limit");
    expect(showNotice).toHaveBeenCalledTimes(1);
    expect(showNotice.mock.calls[0]![0]).toContain("simultaneously open documents");
  });

  it("shows the notice when the ephemeral room is refused at the guest sub-cap", () => {
    const session = fakeSession();
    const showNotice = vi.fn();
    wireCapacityNotice(session, showNotice, false);
    session.fire("tenant_guest_open_document_limit");
    expect(showNotice).toHaveBeenCalledTimes(1);
  });

  it("uses the same i18n key as the main-page toast", () => {
    const session = fakeSession();
    const showNotice = vi.fn();
    wireCapacityNotice(session, showNotice, false);
    session.fire("tenant_open_document_limit");
    expect(showNotice).toHaveBeenCalledWith(i18n.t("collab.notSaving.atCapacity"));
  });

  it("shows guests the guest-facing key, not the member-facing one", () => {
    const session = fakeSession();
    const showNotice = vi.fn();
    wireCapacityNotice(session, showNotice, true);
    session.fire("tenant_guest_open_document_limit");
    expect(showNotice).toHaveBeenCalledWith(i18n.t("collab.notSaving.atCapacityGuest"));
    expect(showNotice.mock.calls[0]![0]).not.toBe(i18n.t("collab.notSaving.atCapacity"));
  });

  it("renders in the current language", async () => {
    await i18n.changeLanguage("ja");
    try {
      const session = fakeSession();
      const showNotice = vi.fn();
      wireCapacityNotice(session, showNotice, false);
      session.fire("tenant_open_document_limit");
      const shown = showNotice.mock.calls[0]![0] as string;
      expect(shown).toBe(i18n.t("collab.notSaving.atCapacity"));
      expect(shown, "not the English string").not.toMatch(/^[\x00-\x7F]*$/);
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("ignores other or absent refusal reasons", () => {
    const session = fakeSession();
    const showNotice = vi.fn();
    wireCapacityNotice(session, showNotice, false);
    session.fire("expired");
    session.fire(undefined);
    expect(showNotice).not.toHaveBeenCalled();
  });

  it("does nothing without a collab session", () => {
    const showNotice = vi.fn();
    expect(() => wireCapacityNotice(undefined, showNotice, false)).not.toThrow();
    expect(showNotice).not.toHaveBeenCalled();
  });
});
