// The toast's action and close button sit inside the card. Sonner's defaults (an inverted pill, a
// close button on the outside corner) are wrong here.
import { describe, it, expect, vi } from "vitest";

vi.mock("sonner", () => ({ Toaster: () => null }));
vi.mock("../app/ThemeProvider", () => ({ useTheme: () => ({ theme: "light" }) }));

const { Toaster, TOAST_CLASSNAMES } = await import("../components/ui/sonner");

describe("toast action sits inside the card", () => {
  it("the Toaster passes the inline action / close-button class names to Sonner", () => {
    // The wrapper returns the <Sonner> element, and its props are what Sonner receives.
    const el = (Toaster as unknown as (p: object) => { props: Record<string, unknown> })({});
    const opts = el.props.toastOptions as { classNames?: Record<string, string> } | undefined;
    expect(opts?.classNames).toBe(TOAST_CLASSNAMES);
  });

  it("the action is a text button in the toast's color, not an inverted pill", () => {
    const a = TOAST_CLASSNAMES.actionButton.split(/\s+/);
    expect(a).toContain("!bg-transparent");
    expect(a).toContain("!text-current");
    expect(a).toContain("!h-7");
  });

  it("the close button is moved inside the right edge", () => {
    const c = TOAST_CLASSNAMES.closeButton.split(/\s+/);
    expect(c).toContain("!left-auto");
    expect(c).toContain("!right-2");
    expect(c).toContain("!transform-none");
    expect(TOAST_CLASSNAMES.toast.split(/\s+/)).toContain("!pr-10");
  });
});
