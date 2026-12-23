// The app tells the server which language it is shown in, once, and only when the server has another one or none.
// @vitest-environment happy-dom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import i18n from "../i18n";

let data: { uiLanguage?: string | null; language?: string | null } | undefined;
const mutate = vi.fn();
vi.mock("../data/queries", () => ({ useAccountSettings: () => ({ data }), useUpdateAccountSettings: () => ({ mutate }) }));
const { UiLanguageReporter } = await import("./UiLanguageReporter");

let host: HTMLDivElement;
let root: Root;
const draw = () => act(async () => { root.render(createElement(UiLanguageReporter)); });
beforeEach(async () => {
  mutate.mockClear();
  host = document.createElement("div");
  root = createRoot(host);
  await i18n.changeLanguage("ja");
});
afterEach(async () => { act(() => root.unmount()); await i18n.changeLanguage("en"); });

describe("UiLanguageReporter", () => {
  it("reports the shown language when the server has none, and nothing but that", async () => {
    data = { uiLanguage: null, language: "fr" };
    await draw();
    expect(mutate.mock.calls.map((c) => c[0])).toEqual([{ uiLanguage: "ja" }]);
  });

  it("says nothing before settings are read, or when the server already knows", async () => {
    data = undefined;
    await draw();
    data = { uiLanguage: "ja" };
    await draw();
    data = {}; // an older server
    await draw();
    expect(mutate).not.toHaveBeenCalled();
  });

  it("says each language once, whatever the server answers: two tabs cannot argue", async () => {
    data = { uiLanguage: null };
    await draw();
    data = { uiLanguage: "en" };
    await draw();
    expect(mutate).toHaveBeenCalledTimes(1);
    await act(async () => { await i18n.changeLanguage("de"); });
    expect(mutate.mock.calls.map((c) => c[0])).toEqual([{ uiLanguage: "ja" }, { uiLanguage: "de" }]);
  });
});
