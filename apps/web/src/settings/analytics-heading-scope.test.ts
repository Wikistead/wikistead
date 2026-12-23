// The admin analytics tab only counts pages the viewer manages, so its heading must not say "workspace".
import { describe, it, expect } from "vitest";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";

describe("admin analytics heading", () => {
  it("names the pages you manage in ja", () => {
    expect(ja.tenantAnalytics.title).toBe("管理しているページの閲覧数");
  });

  it("names the pages you manage in en", () => {
    expect(en.tenantAnalytics.title).toMatch(/pages you manage/i);
    expect(en.tenantAnalytics.title).not.toMatch(/workspace/i);
  });
});
