// @vitest-environment happy-dom
// "Restrict access" and "Freeze editing" are in the page menu, shown only when the route passes their
// handlers, which it does only for page managers. The server enforces permissions regardless.
import { describe, it, expect } from "vitest";
import { overflowItems, runOverflow, type PageControlsProps } from "./PageControls";
import { separatorBefore } from "../ui/OverflowMenu";

const t = (k: string) => k;
const noop = () => {};
const base = { canEdit: true, editing: false, onEdit: noop, onDone: noop, pageId: "p1", onAttachments: noop, onDelete: noop } as PageControlsProps;

describe("restrictions and freeze in the page ⋯ menu", () => {
  it("appear as a group above trash when handlers are passed", () => {
    const items = overflowItems({ ...base, onRestrict: noop, onFreeze: noop }, t);
    const values = items.map((i) => i.value);
    expect(values.slice(-3)).toEqual(["restrict", "freeze", "delete"]);
    const at = values.indexOf("restrict");
    expect(separatorBefore(items)[at], "set apart from the panels above").toBe(true);
    expect(items[at]!.label).toBe("pageAccess.restrictMenu");
    expect(items[at + 1]!.label).toBe("pageAccess.freezeMenu");
  });

  it("are absent without handlers", () => {
    const values = overflowItems(base, t).map((i) => i.value);
    expect(values).not.toContain("restrict");
    expect(values).not.toContain("freeze");
  });

  it("selecting them calls the handlers", () => {
    const ran: string[] = [];
    const p = { ...base, onRestrict: () => ran.push("restrict"), onFreeze: () => ran.push("freeze") };
    runOverflow(p, "restrict");
    runOverflow(p, "freeze");
    expect(ran).toEqual(["restrict", "freeze"]);
  });
});
