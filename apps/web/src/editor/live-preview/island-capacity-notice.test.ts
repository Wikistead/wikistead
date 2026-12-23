// Which capacity notice the island co-edit toast shows for a refused connection, and which wording.
import { describe, it, expect } from "vitest";
import { islandCapacityNotice } from "./decorations";
import i18n from "../../i18n";

describe("islandCapacityNotice", () => {
  it("returns the member notice for the workspace-wide cap", () => {
    const n = islandCapacityNotice("tenant_open_document_limit", false);
    expect(n).not.toBeNull();
    expect(n!.titleKey).toBe("collab.notSaving.atCapacityTitle");
    expect(n!.bodyKey).toBe("collab.notSaving.atCapacity");
  });

  it("returns the guest notice for the guest cap", () => {
    const n = islandCapacityNotice("tenant_guest_open_document_limit", true);
    expect(n).not.toBeNull();
    expect(n!.bodyKey).toBe("collab.notSaving.atCapacityGuest");
    expect(n!.bodyKey).not.toBe("collab.notSaving.atCapacity");
  });

  // The wording follows isGuest. The refusal reason plays no part.
  it("gives a guest refused by the workspace-wide cap the guest wording", () => {
    const n = islandCapacityNotice("tenant_open_document_limit", true);
    expect(n!.bodyKey).toBe("collab.notSaving.atCapacityGuest");
  });

  it("returns null for an unrelated or missing reason", () => {
    expect(islandCapacityNotice("expired", false)).toBeNull();
    expect(islandCapacityNotice(undefined, false)).toBeNull();
  });

  it("returns keys that resolve to distinct i18n strings", () => {
    const member = islandCapacityNotice("tenant_open_document_limit", false)!;
    const guest = islandCapacityNotice("tenant_open_document_limit", true)!;
    expect(i18n.t(member.bodyKey)).not.toBe(i18n.t(guest.bodyKey));
  });
});
