// @vitest-environment happy-dom
// The profile display-name field picks up a changed stored value only while the user has no unsaved
// edit. A refetch is simulated by changing the mocked hook's value and re-rendering the same element.
import { describe, it, expect, vi, afterEach } from "vitest";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";

vi.mock("react-i18next", () => import("../test/i18n-mock"));

vi.mock("../session/SessionProvider", () => ({
  useSession: () => ({ sub: "user:me", displayName: "Alice", picture: null, refresh: vi.fn() }),
}));

let displayNameOverride: string | null = "Alice";

vi.mock("../data/queries", () => ({
  useAccountSettings: () => ({
    data: { canOverrideDisplayName: true, displayNameOverride, oidcDisplayName: "Alice OIDC", hasAvatar: false },
    isLoading: false,
    isError: false,
  }),
  useUpdateAccountSettings: () => ({ isPending: false, mutate: vi.fn() }),
  useUploadAvatar: () => ({ isPending: false, mutateAsync: vi.fn() }),
  useRemoveAvatar: () => ({ isPending: false, mutate: vi.fn() }),
  // Failed on purpose, to skip the activity heatmap.
  useMyActivity: () => ({ isError: true }),
}));

vi.mock("./DeleteAccountSection", () => ({ DeleteAccountSection: () => null }));
vi.mock("./SettingsShell", () => ({ SettingsPane: ({ children }: { children: unknown }) => children }));
vi.mock("../ui/toast", () => ({ notify: { success: vi.fn(), error: vi.fn() } }));

const { ProfileTab } = await import("./AccountPage");

let host: HTMLDivElement;
let root: Root;

const nativeInputSetter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
function typeInto(input: HTMLInputElement, value: string) {
  nativeInputSetter.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  displayNameOverride = "Alice";
});

describe("the display-name field syncs from the server without clobbering an unsaved edit", () => {
  it("does not overwrite text typed after the stored value changed underneath it", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => { root = createRoot(host); root.render(createElement(ProfileTab)); });

    const input = host.querySelector('[data-testid="account-name-input"]') as HTMLInputElement;
    expect(input.value, "seeds from the server value on first load").toBe("Alice");

    act(() => { typeInto(input, "Bobby"); });
    expect(input.value).toBe("Bobby");

    // The stored value changes elsewhere while the field holds an unsaved edit.
    displayNameOverride = "Bob";
    await act(async () => { root.render(createElement(ProfileTab)); });

    expect(input.value, "the unsaved edit is kept").toBe("Bobby");
  });

  it("still syncs a stored value that changed while the field was left untouched", async () => {
    host = document.createElement("div");
    document.body.appendChild(host);
    await act(async () => { root = createRoot(host); root.render(createElement(ProfileTab)); });

    const input = host.querySelector('[data-testid="account-name-input"]') as HTMLInputElement;
    expect(input.value).toBe("Alice");

    displayNameOverride = "Carol";
    await act(async () => { root.render(createElement(ProfileTab)); });

    expect(input.value, "the remote change applies").toBe("Carol");
  });
});
