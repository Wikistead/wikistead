// NoticeBand, called as a plain function so the returned element tree can be inspected via .props
// without a DOM renderer.
import { describe, it, expect } from "vitest";
import type { ReactElement } from "react";
import { TriangleAlert, Info } from "lucide-react";
import { NoticeBand } from "./NoticeBand";

// Inspecting an opaque React element tree.
const p = (el: ReactElement): any => el.props;

describe("NoticeBand", () => {
  it("kind=\"danger\" uses the danger token and the warning-triangle icon", () => {
    const el = NoticeBand({ kind: "danger", title: "T", children: "B" });
    const [iconEl, textEl] = p(el).children as [ReactElement, ReactElement];
    expect(iconEl.type, "the icon is the warning triangle, not the danger octagon or anything else").toBe(TriangleAlert);
    // Text uses --state-danger-fg (contrast-safe on the tint). The raw --danger the tint is mixed from would not be.
    expect(p(iconEl).style.color).toBe("var(--state-danger-fg)");
    expect(p(el).style.borderColor).toContain("var(--danger)");
    expect(p(el).style.backgroundColor).toContain("var(--danger)");
    const [titleEl] = p(textEl).children as [ReactElement, ReactElement];
    expect(p(titleEl).style.color).toBe("var(--state-danger-fg)");
  });

  it("kind=\"info\" uses the accent token and the info-circle icon", () => {
    const el = NoticeBand({ kind: "info", title: "T", children: "B" });
    const [iconEl] = p(el).children as [ReactElement, ReactElement];
    expect(iconEl.type).toBe(Info);
    // As above: --state-info-fg. The raw --accent is wrong here.
    expect(p(iconEl).style.color).toBe("var(--state-info-fg)");
    expect(p(el).style.borderColor).toBe("var(--border)"); // info keeps the ordinary border, and only danger gets the stronger mixed border
    expect(p(el).style.backgroundColor).toContain("var(--accent)");
  });

  it("passes through testId, role and title/children content", () => {
    const el = NoticeBand({ kind: "danger", title: "My Title", children: "My body", testId: "my-band", role: "alert" });
    expect(p(el)["data-testid"]).toBe("my-band");
    expect(p(el).role).toBe("alert");
    expect(p(el)["data-notice-kind"]).toBe("danger");
    const [, textEl] = p(el).children as [ReactElement, ReactElement];
    const [titleEl, bodyEl] = p(textEl).children as [ReactElement, ReactElement];
    expect(p(titleEl).children).toBe("My Title");
    expect(p(bodyEl).children).toBe("My body");
  });

  it("merges a caller className without dropping the base layout classes", () => {
    const el = NoticeBand({ kind: "info", title: "T", children: "B", className: "mb-5" });
    expect(p(el).className).toContain("mb-5");
    expect(p(el).className, "the base flex/panel classes must survive alongside the caller's").toContain("flex");
  });
});
