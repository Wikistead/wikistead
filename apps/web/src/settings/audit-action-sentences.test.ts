import { describe, it, expect } from "vitest";
import { auditFilterFromForm, isAuditFilterActive, EMPTY_AUDIT_FILTER_FORM } from "./AdminAuditTab";

describe("audit filter form", () => {
  it("treats an empty form as no filter", () => {
    expect(auditFilterFromForm(EMPTY_AUDIT_FILTER_FORM)).toEqual({});
    expect(isAuditFilterActive(auditFilterFromForm(EMPTY_AUDIT_FILTER_FORM))).toBe(false);
    expect(auditFilterFromForm({ ...EMPTY_AUDIT_FILTER_FORM, actor: "   " })).toEqual({});
  });

  it("converts days to local midnights and includes the end day", () => {
    const f = auditFilterFromForm({ actor: " alice@x.test ", category: "member", from: "2026-03-02", to: "2026-03-04" });
    expect(f.actor).toBe("alice@x.test");
    expect(f.category).toBe("member");
    expect(new Date(f.from!).getTime()).toBe(new Date(2026, 2, 2, 0, 0, 0).getTime());
    expect(new Date(f.to!).getTime()).toBe(new Date(2026, 2, 5, 0, 0, 0).getTime());
    expect(isAuditFilterActive(f)).toBe(true);
  });
});
