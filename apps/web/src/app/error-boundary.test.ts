// @vitest-environment happy-dom
//
// The error boundary catches render errors such as a stale lazy chunk after a deploy. Renders the real
// component through react-dom so its catch methods run.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

const { ErrorBoundary, ROOT_TEST_ID } = await import("./ErrorBoundary");

function Bomb({ message }: { message: string }): never {
  throw new Error(message);
}

// Silence the console.error output React and the boundary produce for handled errors.
let errSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => { errSpy.mockRestore(); });

async function mount(child: ReturnType<typeof createElement>, testId?: string): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const props: { children: typeof child; testId?: string } = testId ? { children: child, testId } : { children: child };
  await act(async () => {
    root.render(createElement(ErrorBoundary, props));
  });
  return { container, root };
}

describe("ErrorBoundary", () => {
  it("renders children when nothing throws", async () => {
    const { container, root } = await mount(createElement("span", { "data-testid": "ok" }, "fine"));
    expect(container.querySelector('[data-testid="ok"]')?.textContent).toBe("fine");
    await act(async () => root.unmount());
  });

  it("catches a render-time throw and shows the fallback (default testid = root)", async () => {
    const { container, root } = await mount(createElement(Bomb, { message: "boom" }));
    const fallback = container.querySelector(`[data-testid="${ROOT_TEST_ID}"]`);
    expect(fallback, "the boundary must render something, not disappear into a blank tree").not.toBeNull();
    expect(fallback?.textContent).toContain("errorBoundary.title");
    await act(async () => root.unmount());
  });

  it("uses a caller-supplied testId (the major-surface wiring)", async () => {
    const { container, root } = await mount(createElement(Bomb, { message: "boom" }), "admin-error-boundary");
    expect(container.querySelector('[data-testid="admin-error-boundary"]')).not.toBeNull();
    await act(async () => root.unmount());
  });

  it("shows the new-release message for a failed dynamic import", async () => {
    const { container, root } = await mount(
      createElement(Bomb, { message: "Failed to fetch dynamically imported module: https://x/chunk-abc123.js" }),
    );
    const fallback = container.querySelector(`[data-testid="${ROOT_TEST_ID}"]`)!;
    expect(fallback.textContent).toContain("errorBoundary.chunkFailed");
    expect(fallback.textContent).not.toContain("errorBoundary.generic");
    await act(async () => root.unmount());
  });

  it("shows the generic message for other errors", async () => {
    const { container, root } = await mount(createElement(Bomb, { message: "TypeError: x is not a function" }));
    const fallback = container.querySelector(`[data-testid="${ROOT_TEST_ID}"]`)!;
    expect(fallback.textContent).toContain("errorBoundary.generic");
    expect(fallback.textContent).not.toContain("errorBoundary.chunkFailed");
    await act(async () => root.unmount());
  });

  it("reloads the page from the reload button", async () => {
    const reload = vi.fn();
    const original = window.location;
    // happy-dom's location.reload is not spy-able in place, so replace the whole object for this test.
    Object.defineProperty(window, "location", { value: { ...original, reload }, writable: true });
    const { container, root } = await mount(createElement(Bomb, { message: "boom" }));
    const button = container.querySelector(`[data-testid="${ROOT_TEST_ID}-reload"]`) as HTMLButtonElement;
    expect(button, "there must be a way back").not.toBeNull();
    await act(async () => { button.click(); });
    expect(reload).toHaveBeenCalledTimes(1);
    await act(async () => root.unmount());
    Object.defineProperty(window, "location", { value: original, writable: true });
  });
});

describe("the messages exist in every locale", () => {
  it("has the messages in every registered language", () => {
    // Reads the locale files directly, since "../i18n" needs `initReactI18next`, which is mocked away.
    const localesDir = resolve(import.meta.dirname, "../i18n/locales");
    const langs = readdirSync(localesDir).filter((f) => f.endsWith(".json")).map((f) => f.replace(/\.json$/, ""));
    expect(langs.length, "the locale directory must not be empty").toBeGreaterThanOrEqual(12);
    for (const lang of langs) {
      const locale = JSON.parse(
        readFileSync(resolve(localesDir, `${lang}.json`), "utf8"),
      ) as Record<string, Record<string, string>>;
      for (const key of ["title", "chunkFailed", "generic", "reload"]) {
        expect(locale.errorBoundary?.[key], `${lang} is missing errorBoundary.${key}`).toBeTruthy();
      }
    }
    const en = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/en.json"), "utf8")) as Record<string, Record<string, string>>;
    const ja = JSON.parse(readFileSync(resolve(import.meta.dirname, "../i18n/locales/ja.json"), "utf8")) as Record<string, Record<string, string>>;
    expect(ja.errorBoundary!.title).not.toBe(en.errorBoundary!.title);
    // The message mentions reloading and the new release.
    expect(en.errorBoundary!.chunkFailed).toMatch(/new version/i);
    expect(en.errorBoundary!.chunkFailed).toMatch(/reload/i);
  });
});
