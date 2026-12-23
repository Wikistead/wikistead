// How the AI tab presents the `openai-compatible` provider: hidden on a hosted deployment, disabled with a visible
// reason when self-hosted without AI_ALLOW_CUSTOM_ENDPOINT, and enabled when the flag is on.
// @vitest-environment happy-dom
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { createElement, act } from "react";
// The save bar and leave guard need a router.
import { MemoryRouter } from "react-router-dom";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

let capability: { customEndpointAllowed: boolean };
let entitlements: { selfHosted: boolean };
let providerConfig: { provider: string; model: string; baseUrl?: string } | null = null;
vi.mock("../data/queries", () => ({
  useAiProviderConfig: () => ({ data: providerConfig, isSuccess: true }),
  useUpdateAiProviderConfig: () => ({ mutate: () => {}, isPending: false }),
  useDeleteAiProviderConfig: () => ({ mutate: () => {}, isPending: false }),
  useAdminAiSettings: () => ({ data: { aiEnabled: false }, isLoading: false }),
  useUpdateAdminAiSettings: () => ({ mutate: () => {}, isPending: false }),
  useAiCapability: () => ({ data: { available: false, entitled: true, configured: false, tenantEnabled: false, ...capability } }),
  useEntitlements: () => ({ data: { branding: true, ...entitlements } }),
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

// Re-renders the same root when called more than once in a test.
function draw() {
  act(() => {
    if (!root) root = createRoot(container);
    root.render(createElement(MemoryRouter, null, createElement(AdminAiTab)));
  });
  return container;
}

const reason = () => container.querySelector('[data-testid="ai-custom-endpoint-disabled-reason"]');

describe("AdminAiTab custom endpoint reason", () => {
  it("shows no reason line when hosted", () => {
    entitlements = { selfHosted: false };
    capability = { customEndpointAllowed: false };
    draw();
    expect(reason(), "no reason line when hosted").toBeNull();
  });

  it("shows no reason line when hosted even with the flag on", () => {
    entitlements = { selfHosted: false };
    capability = { customEndpointAllowed: true };
    draw();
    expect(reason()).toBeNull();
  });

  it("shows the reason line when self-hosted with the flag off", () => {
    entitlements = { selfHosted: true };
    capability = { customEndpointAllowed: false };
    draw();
    const el = reason();
    expect(el, "reason line shown").not.toBeNull();
    // t() is mocked to return the key.
    expect(el!.textContent).toBe("adminAi.customEndpointDisabledHint");
  });

  it("shows no reason line when self-hosted with the flag on", () => {
    entitlements = { selfHosted: true };
    capability = { customEndpointAllowed: true };
    draw();
    expect(reason(), "no reason line with the flag on").toBeNull();
  });

  it("toggles the reason line when only the flag changes", () => {
    entitlements = { selfHosted: true };
    capability = { customEndpointAllowed: false };
    draw();
    expect(reason(), "off → reason shown").not.toBeNull();

    capability = { customEndpointAllowed: true };
    draw();
    expect(reason(), "on → reason hidden").toBeNull();

    capability = { customEndpointAllowed: false };
    draw();
    expect(reason(), "off again → reason shown").not.toBeNull();
  });

  it("toggles the reason line when only selfHosted changes", () => {
    entitlements = { selfHosted: false };
    capability = { customEndpointAllowed: false };
    draw();
    expect(reason(), "hosted → no reason line").toBeNull();

    entitlements = { selfHosted: true };
    draw();
    expect(reason(), "self-hosted → reason shown").not.toBeNull();

    entitlements = { selfHosted: false };
    draw();
    expect(reason(), "hosted again → no reason line").toBeNull();
  });
});

// Radix opens a Select on pointerdown, and only mounts its options once open.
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
async function openProviderSelect() {
  const trigger = container.querySelector('[data-testid="ai-provider"]')!;
  await act(async () => { dispatchRealClick(trigger); });
  await flushMacrotask();
  await flushMacrotask();
}

describe("Provider select openai-compatible option", () => {
  it("is not listed when hosted", async () => {
    entitlements = { selfHosted: false };
    capability = { customEndpointAllowed: false };
    draw();
    await openProviderSelect();
    expect(document.querySelector('[data-testid="ai-provider-openai-compatible"]')).toBeNull();
    expect(document.querySelector('[data-testid="ai-provider-gemini"]'), "the list opened").not.toBeNull();
  });

  it("is listed but disabled when self-hosted with the flag off", async () => {
    entitlements = { selfHosted: true };
    capability = { customEndpointAllowed: false };
    draw();
    await openProviderSelect();
    const opt = document.querySelector('[data-testid="ai-provider-openai-compatible"]');
    expect(opt, "option listed").not.toBeNull();
    expect(opt!.getAttribute("aria-disabled")).toBe("true");
    expect(opt!.hasAttribute("data-disabled")).toBe(true);
  });

  it("is listed and enabled when self-hosted with the flag on", async () => {
    entitlements = { selfHosted: true };
    capability = { customEndpointAllowed: true };
    draw();
    await openProviderSelect();
    const opt = document.querySelector('[data-testid="ai-provider-openai-compatible"]');
    expect(opt).not.toBeNull();
    expect(opt!.hasAttribute("data-disabled")).toBe(false);
  });
});

describe("Base URL field", () => {
  it("is hidden for an anthropic config", () => {
    entitlements = { selfHosted: true };
    capability = { customEndpointAllowed: true };
    providerConfig = { provider: "anthropic", model: "claude-x" };
    draw();
    expect(container.querySelector('[data-testid="ai-base-url"]')).toBeNull();
  });

  it("is shown and pre-filled for an openai-compatible config", () => {
    entitlements = { selfHosted: true };
    capability = { customEndpointAllowed: true };
    providerConfig = { provider: "openai-compatible", model: "llama3", baseUrl: "http://localhost:11434/v1" };
    draw();
    const input = container.querySelector('[data-testid="ai-base-url"]') as HTMLInputElement | null;
    expect(input, "base URL field rendered").not.toBeNull();
    expect(input!.value).toBe("http://localhost:11434/v1");
  });
});
