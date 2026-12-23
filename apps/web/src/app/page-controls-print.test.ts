// @vitest-environment happy-dom
import { describe, it, expect } from "vitest";
import { overflowItems, flattenOverflow } from "./PageControls";

// Print uses the same server-rendered document as the HTML export, so both menu items are enabled.
const t = (k: string) => k;
const props = { pageId: "p1", onPrint: () => {}, onExportHtml: () => {} } as unknown as Parameters<typeof overflowItems>[0];

describe("Print in the page menu", () => {
  it("is present and enabled", () => {
    const print = flattenOverflow(overflowItems(props, t)).find((i) => i.testId === "print-page");
    expect(print, "Print is offered").toBeDefined();
    expect(print!.disabled, "…and it is not sealed").toBeFalsy();
    expect((print as { hint?: string }).hint, "no 'temporarily unavailable' hint remains").toBeUndefined();
  });

  it("the HTML export item is enabled too", () => {
    const exp = flattenOverflow(overflowItems(props, t)).find((i) => i.testId === "export-page-html");
    expect(exp).toBeDefined();
    expect(exp!.disabled).toBeFalsy();
  });

  it("is absent without a print handler", () => {
    const none = overflowItems({ pageId: "p1" } as unknown as Parameters<typeof overflowItems>[0], t);
    expect(flattenOverflow(none).find((i) => i.testId === "print-page")).toBeUndefined();
  });
});
