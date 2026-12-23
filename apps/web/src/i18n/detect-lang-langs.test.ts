import { describe, it, expect, afterEach } from "vitest";
import { detectLang, LANGS } from "./index";

// detectLang() reads LANGS rather than comparing against 'en'/'ja'. The LANGS array is mutated at runtime here
// so the test does not depend on which languages ship.

const KEY = "wks.lang";

function withGlobals(localStorageValue: string | null | undefined, navigatorLanguage: string, fn: () => void) {
  const store = new Map<string, string>();
  if (localStorageValue != null) store.set(KEY, localStorageValue);
  const fakeStorage: Pick<Storage, "getItem" | "setItem"> = {
    getItem: (k) => store.get(k) ?? null,
    setItem: (k, v) => { store.set(k, v); },
  };
  const prevStorage = (globalThis as { localStorage?: unknown }).localStorage;
  const prevNavigator = (globalThis as { navigator?: unknown }).navigator;
  Object.defineProperty(globalThis, "localStorage", { value: fakeStorage, configurable: true });
  Object.defineProperty(globalThis, "navigator", { value: { language: navigatorLanguage }, configurable: true });
  try {
    fn();
  } finally {
    Object.defineProperty(globalThis, "localStorage", { value: prevStorage, configurable: true });
    Object.defineProperty(globalThis, "navigator", { value: prevNavigator, configurable: true });
  }
}

describe("detectLang reads LANGS, not a hardcoded 'ja'", () => {
  // Snapshot and restore the real contents so later tests see the shipped LANGS.
  const shipped = [...(LANGS as unknown as string[])];
  afterEach(() => {
    (LANGS as unknown as string[]).length = 0;
    (LANGS as unknown as string[]).push(...shipped);
  });

  it("uses a stored registered language", () => {
    withGlobals("ja", "en-US", () => {
      expect(detectLang()).toBe("ja");
    });
  });

  it("falls back to the browser language for an unknown stored value", () => {
    // "xx" is not a real language subtag, so it will never be registered.
    withGlobals("xx", "ja-JP", () => {
      expect(detectLang()).toBe("ja");
    });
  });

  it("defaults to English with no stored value and an unknown browser language", () => {
    withGlobals(null, "xx-XX", () => {
      expect(detectLang()).toBe("en");
    });
  });

  it("detects a third registered language from storage and from the browser", () => {
    (LANGS as unknown as string[]).push("de");
    withGlobals("de", "en-US", () => {
      expect(detectLang()).toBe("de");
    });
    withGlobals(null, "de-AT", () => {
      // primary-subtag match: browser reports a region LANGS doesn't carry for 'de'
      expect(detectLang()).toBe("de");
    });
  });

  it("prefers an exact region-qualified entry over a bare-subtag match", () => {
    (LANGS as unknown as string[]).push("pt-BR");
    withGlobals(null, "pt-BR", () => {
      expect(detectLang()).toBe("pt-BR");
    });
  });
});
