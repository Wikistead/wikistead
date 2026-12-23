// The AI API key field offers "leave blank to keep the current key" only while provider and baseUrl
// match the saved config, and the server requires a new key when the destination changes.
// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createElement, act } from "react";
// The save bar and leave guard use the router.
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

let providerConfig: { provider: string; model: string; baseUrl?: string } | null = null;
vi.mock("../data/queries", () => ({
  useAiProviderConfig: () => ({ data: providerConfig, isSuccess: true }),
  useUpdateAiProviderConfig: () => ({ mutate: () => {}, isPending: false }),
  useDeleteAiProviderConfig: () => ({ mutate: () => {}, isPending: false }),
  useAdminAiSettings: () => ({ data: { aiEnabled: false }, isLoading: false }),
  useUpdateAdminAiSettings: () => ({ mutate: () => {}, isPending: false }),
  useAiCapability: () => ({ data: { available: false, entitled: true, configured: false, tenantEnabled: false, customEndpointAllowed: true } }),
  useEntitlements: () => ({ data: { branding: true, selfHosted: true } }),
}));

const { AdminAiTab } = await import("./AdminAiTab");

let container: HTMLDivElement;
let root: Root | null;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = null;
  providerConfig = null;
});

afterEach(() => {
  if (root) act(() => { root!.unmount(); });
  container.remove();
});

function draw() {
  act(() => {
    if (!root) root = createRoot(container);
    root.render(createElement(MemoryRouter, null, createElement(AdminAiTab)));
  });
  return container;
}

const keyInput = () => container.querySelector('[data-testid="ai-api-key"]') as HTMLInputElement | null;
const hint = () => container.querySelector('[data-testid="ai-api-key-required-hint"]');

// Radix opens a Select on pointerdown (a `click` alone does nothing) and portals its options once open.
function dispatchRealClick(el: Element): void {
  const base = { bubbles: true, cancelable: true, composed: true, button: 0 } as const;
  el.dispatchEvent(new PointerEvent("pointerdown", base));
  el.dispatchEvent(new MouseEvent("mousedown", base));
  el.dispatchEvent(new PointerEvent("pointerup", base));
  el.dispatchEvent(new MouseEvent("mouseup", base));
  el.dispatchEvent(new MouseEvent("click", base));
}
function flushMacrotask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}
async function selectProvider(value: string): Promise<void> {
  const trigger = container.querySelector('[data-testid="ai-provider"]')!;
  await act(async () => { dispatchRealClick(trigger); });
  await flushMacrotask();
  await flushMacrotask();
  const opt = document.querySelector(`[data-testid="ai-provider-${value}"]`)!;
  await act(async () => { dispatchRealClick(opt); });
  await flushMacrotask();
}

// React ignores a plain `.value =` on a controlled input, so use the native setter.
const nativeInputSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!;
function typeInto(el: HTMLInputElement, value: string) {
  act(() => {
    nativeInputSetter.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("API key field when the destination changes", () => {
  it("shows no keep placeholder and no hint without an existing config", () => {
    providerConfig = null;
    draw();
    expect(keyInput()!.placeholder).toBe("");
    expect(hint()).toBeNull();
  });

  it("offers to keep the key when nothing changed", () => {
    providerConfig = { provider: "anthropic", model: "claude-x" };
    draw();
    expect(keyInput()!.placeholder).toBe("adminAi.apiKeyKeep");
    expect(hint()).toBeNull();
  });

  it("requires a new key when baseUrl changes", () => {
    providerConfig = { provider: "openai-compatible", model: "llama3", baseUrl: "http://localhost:11434/v1" };
    draw();
    expect(hint(), "no hint before editing").toBeNull();

    typeInto(container.querySelector('[data-testid="ai-base-url"]') as HTMLInputElement, "http://localhost:11434/v2");
    expect(hint(), "hint after baseUrl change").not.toBeNull();
    expect(keyInput()!.placeholder).toBe("");
  });

  it("requires a new key when the provider changes", async () => {
    providerConfig = { provider: "anthropic", model: "claude-x" };
    draw();
    expect(hint(), "no hint before selecting").toBeNull();

    await selectProvider("gemini");
    expect(hint(), "hint after provider change").not.toBeNull();
    expect(keyInput()!.placeholder).toBe("");
  });

  it("clears the hint when baseUrl is restored", () => {
    providerConfig = { provider: "openai-compatible", model: "llama3", baseUrl: "http://localhost:11434/v1" };
    draw();
    const baseUrlInput = container.querySelector('[data-testid="ai-base-url"]') as HTMLInputElement;

    typeInto(baseUrlInput, "http://localhost:11434/v2");
    expect(hint()).not.toBeNull();

    typeInto(baseUrlInput, "http://localhost:11434/v1");
    expect(hint(), "no hint after restoring baseUrl").toBeNull();
    expect(keyInput()!.placeholder).toBe("adminAi.apiKeyKeep");
  });

  it("clears the hint when the provider is restored", async () => {
    providerConfig = { provider: "anthropic", model: "claude-x" };
    draw();

    await selectProvider("gemini");
    expect(hint()).not.toBeNull();

    await selectProvider("anthropic");
    expect(hint(), "no hint after restoring provider").toBeNull();
    expect(keyInput()!.placeholder).toBe("adminAi.apiKeyKeep");
  });
});
