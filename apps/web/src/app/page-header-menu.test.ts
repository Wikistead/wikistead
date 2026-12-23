// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { overflowItems, flattenOverflow, pageDeleteEntries, type PageControlsProps } from "./PageControls";
import { separatorBefore } from "../ui/OverflowMenu";

// The page header's ⋯ menu: grouped, short, and with the promoted actions (share / comments / history)
// out of it while the header has room for them as buttons.
const t = (k: string, o?: Record<string, unknown>) => (o && "count" in o ? `${k}:${String(o.count)}` : k);
const noop = () => {};
const everything = {
  canEdit: true, editing: false, onEdit: noop, onDone: noop, pageId: "p1",
  onShare: noop, onToggleComments: noop, openComments: 2, onHistory: noop, onAttachments: noop,
  onExport: noop, onExportHtml: noop, onPrint: noop, onDelete: noop, onDuplicate: noop, onSaveTemplate: noop,
  onRelated: noop, onAnalytics: noop, onAssistant: noop,
} as PageControlsProps;
const watch = { page: { watching: false, toggle: noop, disabled: false } };

describe("page header ⋯ menu", () => {
  it("is grouped [keep] [output] [panels] [danger], with trash last", () => {
    const items = overflowItems(everything, t, watch);
    expect(items.map((i) => i.value)).toEqual([
      "watch", "duplicate", "save-template",
      "output",
      "attachments", "related", "analytics", "assistant",
      "delete",
    ]);
    expect(items.map((i) => i.group)).toEqual(["keep", "keep", "keep", "output", "panels", "panels", "panels", "panels", "danger"]);
    // One separator between each pair of groups.
    expect(separatorBefore(items).filter(Boolean)).toHaveLength(3);
  });

  it("puts Markdown / HTML / Print·PDF in one Export submenu", () => {
    const output = overflowItems(everything, t, watch).find((i) => i.value === "output");
    expect(output?.children?.map((c) => c.testId)).toEqual(["export-page", "export-page-html", "print-page"]);
  });

  it("does not offer Share, Comments, History or Permissions while the header shows them", () => {
    const ids = flattenOverflow(overflowItems(everything, t, watch)).map((i) => i.testId);
    for (const gone of ["share-page", "comments-toggle", "history-toggle", "permissions-open"]) expect(ids).not.toContain(gone);
  });

  it("folds the header buttons into the first group on narrow layouts", () => {
    const items = overflowItems(everything, t, watch, { folded: true });
    expect(items.slice(0, 3).map((i) => i.testId)).toEqual(["comments-toggle", "history-toggle", "share-page"]);
    expect(items[0]!.label).toBe("page.commentsCount:2");
    expect(new Set(items.slice(0, 3).map((i) => i.group))).toEqual(new Set(["header"]));
  });

  it("folded edit mode offers Done, Vim and a direct display-mode submenu", () => {
    const items = overflowItems({ ...everything, editing: true, onToggleVim: noop, vim: true, onSetDisplayMode: noop, displayMode: "source" }, t, undefined, { folded: true });
    expect(items[0]!.testId).toBe("view-toggle");
    const vim = items.find((i) => i.testId === "vim-toggle");
    expect(vim?.checked).toBe(true);
    const modes = items.find((i) => i.testId === "displaymode-menu");
    expect(modes?.children?.find((c) => c.checked)?.value).toBe("mode:source");
  });

  it("has exactly one delete entry per space delete mode", () => {
    expect(pageDeleteEntries("trash_only")).toEqual({ trash: true, forever: false });
    expect(pageDeleteEntries("both")).toEqual({ trash: true, forever: false });
    // Without trash, the permanent entry (typed confirmation) is the only way to delete.
    expect(pageDeleteEntries("direct_only")).toEqual({ trash: false, forever: true });
  });
});
