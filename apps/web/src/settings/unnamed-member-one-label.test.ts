// A member with no name reads the same on every screen. `memberLabel` is the one wording. This checks
// the output of the row builder and the label. The call sites are not checked.
import { describe, it, expect } from "vitest";
import { buildUnifiedRows } from "./tenant-role-rows";
import { memberLabel, shortPrincipalId } from "../ui/principal-label";
import { authorLabel } from "../comments/AuthorChip";
import { actorLabel } from "../notifications/feedLabels";
import { revisionAuthorLabel } from "../history/HistoryPanel";

const UNKNOWN = "Unnamed member";
const LONG = "89e72bb9f2d5effccbf6fe2784f01fe06057f960f06ccb109ef4a0cdef17791c";

describe("one wording for a member with no name", () => {
  it("the roster row does not print the subject id", () => {
    const rows = buildUnifiedRows(
      [{ sub: LONG, displayName: null, email: null, role: "member", groups: null }],
      [], new Set(), [], UNKNOWN,
    );
    const row = rows.find((r) => r.kind === "user")!;
    expect(row.label, "a 64-character hex string is not a name").not.toContain(LONG);
    expect(row.label).toBe(`${UNKNOWN} (${shortPrincipalId(LONG)})`);
  });

  it("a label built directly matches the roster row", () => {
    // The row builder and a direct call site must agree.
    const rows = buildUnifiedRows(
      [{ sub: LONG, displayName: null, email: null, role: "member", groups: null }],
      [], new Set(), [], UNKNOWN,
    );
    expect(rows.find((r) => r.kind === "user")!.label).toBe(memberLabel(LONG, null, UNKNOWN));
  });

  it("an email still names somebody in the admin's own roster", () => {
    // The roster is the admin's own, so an email is shown. Only the id is never a name.
    const rows = buildUnifiedRows(
      [{ sub: LONG, displayName: null, email: "ada@example.test", role: "member", groups: null }],
      [], new Set(), [], UNKNOWN,
    );
    expect(rows.find((r) => r.kind === "user")!.label).toBe("ada@example.test");
  });

  it("a blank name is not a name", () => {
    const rows = buildUnifiedRows(
      [{ sub: LONG, displayName: "   ", email: null, role: "member", groups: null }],
      [], new Set(), [], UNKNOWN,
    );
    expect(rows.find((r) => r.kind === "user")!.label).toBe(`${UNKNOWN} (${shortPrincipalId(LONG)})`);
  });
});

// ── surfaces outside settings ───────────────────────────────────────────
//
// Comments, the revision list and the notification feed. A password invite mints `wlocal_<uuid>` with
// no `@`, so the initial admin hits the fallback on day one.
const WLOCAL = "wlocal_11111111-2222-3333-4444-555555555555";
const t = ((k: string) => (k === "notifications.guest" ? "Guest" : UNKNOWN)) as never;

describe("the same wording off the settings screens", () => {
  it("the comment author chip and the revision list name them the same way as the roster", () => {
    expect(authorLabel(WLOCAL, "Guest", UNKNOWN)).toBe(memberLabel(WLOCAL, null, UNKNOWN));
    expect(authorLabel(WLOCAL, "Guest", UNKNOWN)).not.toContain(WLOCAL);
  });

  it("the revision list names an actor of an unrecognised shape, rather than printing it", () => {
    // A createdBy that is neither `user:`-prefixed nor a guest.
    expect(revisionAuthorLabel(WLOCAL, UNKNOWN, "Guest")).toBe(memberLabel(WLOCAL, null, UNKNOWN));
    expect(revisionAuthorLabel(`user:${WLOCAL}`, UNKNOWN, "Guest")).toBe(memberLabel(WLOCAL, null, UNKNOWN));
    // A resolved name and a missing actor keep their own results.
    expect(revisionAuthorLabel(null, UNKNOWN, "Guest")).toBe(UNKNOWN);
    expect(revisionAuthorLabel(`user:${WLOCAL}`, UNKNOWN, "Guest", { [WLOCAL]: { displayName: "Ada" } })).toBe("Ada");
  });

  it("the notification feed and Recent Changes do too", () => {
    expect(actorLabel(`user:${WLOCAL}`, t)).toBe(memberLabel(WLOCAL, null, UNKNOWN));
    expect(actorLabel(`user:${WLOCAL}`, t)).not.toContain(WLOCAL);
  });

  it("guests keep their own short pseudonym", () => {
    expect(authorLabel("anon:7f3a1b2c3d4e", "Guest", UNKNOWN)).toBe("Guest 7f3a");
    expect(actorLabel("guest:3ca39b02-d803-4362-a976-90a7b5bdc46c", t)).toBe("Guest 3ca3");
  });

  it("a member with a name is still named", () => {

    expect(authorLabel("ada@example.test", "Guest", UNKNOWN)).toBe("ada");
  });
});
