// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { builtInRoleNames, commentAudienceSummary, commentToggleDelta } from "./SpaceMembersTab";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

// Comment audience copy on the space Members tab: the summary is the roles that always comment plus
// whatever the two switches add, and there is no grant-count line.
type Dict = Record<string, unknown>;
const sm = (loc: Dict) => (loc as { spaceMembers: Record<string, string> }).spaceMembers;
const tFor = (loc: Dict) => (k: string, o?: Record<string, unknown>) => {
  const roles = (loc as { roleNames: Record<string, string> }).roleNames;
  let s = k.startsWith("roleNames.") ? roles[k.slice("roleNames.".length)] ?? k : sm(loc)[k.replace(/^spaceMembers\./, "")] ?? k;
  for (const [key, v] of Object.entries(o ?? {})) s = s.replace(`{{${key}}}`, String(v));
  return s;
};

describe("comment audience summary", () => {
  for (const [name, loc] of [["en", en], ["ja", ja]] as const) {
    it(`adds switches to the ${name} summary while the baseline always stays`, () => {
      const t = tFor(loc);
      const base = commentAudienceSummary(t, { members: false, guests: false });
      const withMembers = commentAudienceSummary(t, { members: true, guests: false });
      const withBoth = commentAudienceSummary(t, { members: true, guests: true });
      const editors = t("spaceMembers.commentSummaryEditors", builtInRoleNames(t));
      expect(editors, "no unfilled placeholders").not.toMatch(/\{\{/);
      for (const s of [base, withMembers, withBoth]) expect(s).toContain(editors);
      expect(base).not.toContain(sm(loc).commentSummaryMembers);
      expect(withMembers).toContain(sm(loc).commentSummaryMembers);
      expect(withMembers).not.toContain(sm(loc).commentSummaryGuests);
      expect(withBoth).toContain(sm(loc).commentSummaryGuests);
    });

    it(`has on/off lines for both ${name} switches`, () => {
      const d = sm(loc);
      for (const k of ["commentMembersOn", "commentMembersOff", "commentGuestsOn", "commentGuestsOff"]) {
        expect(d[k], `${k} exists`).toBeTruthy();
      }
      expect(d.commentMembersOn).not.toBe(d.commentMembersOff);
      expect(d.commentGuestsOn).not.toBe(d.commentGuestsOff);
      // With guests off no guest can comment, edit-link guests included.
      expect(d.commentGuestsOff).not.toMatch(/edit right|編集権/);
      expect(d.commentGuestsOn.toLowerCase()).toMatch(/edit|編集/);
    });

    it(`names the built-in roles in the ${name} members off line`, () => {
      const t = tFor(loc);
      const roles = (loc as { roleNames: Record<string, string> }).roleNames;
      const off = commentToggleDelta(t, "spaceMembers.commentMembersOff");
      expect(off).not.toMatch(/\{\{/);
      expect(off).toContain(roles.manager);
      expect(off).toContain(roles.moderator);
    });

    it(`has no grant-count strings for ${name}`, () => {
      const d = sm(loc);
      for (const k of ["commentBaselineGrants", "commentBaselineGrants_zero", "commentSummaryGrants"]) {
        expect(d[k], `${k} should not exist`).toBeUndefined();
      }
    });
  }
});
