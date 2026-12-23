// A failed template-body fetch shows LoadFailed instead of loading forever. TemplateBodyPreview (the
// editor's read-only mount) is stubbed.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));
vi.mock("../editor/TemplateBodyPreview", () => ({
  TemplateBodyPreview: (props: { testid?: string }) => createElement("div", { "data-testid": props.testid }),
}));

const TEMPLATES = [{ id: "t1", name: "One", scope: "tenant" as const }];
let bodyData: { id: string; name: string; scope: string; body: string } | undefined;
let bodyIsLoading = false;
let bodyIsError = false;
let bodyRefetch: ReturnType<typeof vi.fn>;

vi.mock("../data/queries", () => ({
  useTemplates: () => ({ data: TEMPLATES, isLoading: false, isError: false, refetch: vi.fn() }),
  useTemplateBody: () => ({ data: bodyData, isLoading: bodyIsLoading, isError: bodyIsError, refetch: (...a: unknown[]) => bodyRefetch(...a) }),
}));

const { TemplatePickerDialog } = await import("./TemplatePickerDialog");

let host: HTMLDivElement;
let root: Root;

function draw() {
  host = document.createElement("div");
  document.body.appendChild(host);
  act(() => {
    root = createRoot(host);
    root.render(createElement(TemplatePickerDialog, { open: true, spaceId: null, onClose: () => {}, onPick: () => {} }));
  });
  return host;
}

beforeEach(() => {
  bodyData = undefined;
  bodyIsLoading = false;
  bodyIsError = false;
  bodyRefetch = vi.fn();
});

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

describe('a failed template-body read is not a permanent "Loading…"', () => {
  it("a successful body read shows the preview", () => {
    bodyData = { id: "t1", name: "One", scope: "tenant", body: "hi" };
    const el = draw();
    expect(document.body.querySelector('[data-testid="template-picker-preview-body"]')).toBeTruthy();
    expect(document.body.querySelector('[data-testid="template-picker-preview-failed"]')).toBeFalsy();
  });

  it("a failed body read shows LoadFailed instead of loading", () => {
    bodyIsLoading = false;
    bodyIsError = true;
    bodyData = undefined;
    const el = draw();
    expect(document.body.querySelector('[data-testid="template-picker-preview-failed"]'), "LoadFailed must render on a failed read").toBeTruthy();
    expect(document.body.querySelector('[data-testid="template-picker-preview-skeleton"]'), "must not sit on the loading skeleton").toBeFalsy();
    expect(document.body.querySelector('[data-testid="template-picker-preview-body"]')).toBeFalsy();
  });

  it("the retry re-fetches the template body", () => {
    bodyIsError = true;
    const el = draw();
    const retry = document.body.querySelector('[data-testid="template-picker-preview-failed-retry"]') as HTMLButtonElement;
    expect(retry).toBeTruthy();
    act(() => { retry.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    expect(bodyRefetch).toHaveBeenCalledTimes(1);
  });
});
