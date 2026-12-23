// Built-in role names are localized through one helper. Ids stay unchanged on the wire. Custom role
// names are never translated, even when spelled like a built-in.
import { describe, it, expect } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { CAP_NOUN, BUILTIN_ROLE_IDS, BUILTIN_ROLE_NAME_KEYS, roleDisplayName, capRoleName } from "./role-nouns";
import { BUILT_IN_TIERS } from "./tenant-role-rows";
import { LANGS } from "@wikistead/i18n-shared";

const LOCALES = resolve(import.meta.dirname, "../i18n/locales");
const bundle = (lang: string) => JSON.parse(readFileSync(resolve(LOCALES, `${lang}.json`), "utf8")) as Record<string, unknown>;
const tFor = (lang: string) => {
  const b = bundle(lang);
  return (k: string): string =>
    (k.split(".").reduce<unknown>((o, p) => (o as Record<string, unknown> | undefined)?.[p], b) as string | undefined) ?? k;
};

describe("built-in role ids", () => {
  it("cover every space/page noun and both tenant tiers", () => {
    expect([...BUILTIN_ROLE_IDS].sort()).toEqual([...new Set([...Object.values(CAP_NOUN), ...BUILT_IN_TIERS])].sort());
  });
});

describe("built-in role names per locale", () => {
  it("the locale directory matches the registered languages", () => {
    const files = readdirSync(LOCALES).filter((f) => f.endsWith(".json")).map((f) => f.slice(0, -5)).sort();
    expect(files).toEqual([...LANGS].sort());
    expect(files.length).toBe(12);
  });

  it.each([...LANGS])("has a non-empty, distinct %s name for each built-in", (lang) => {
    const names = bundle(lang).roleNames as Record<string, unknown> | undefined;
    expect(names, `${lang} has no roleNames section`).toBeTruthy();
    for (const k of BUILTIN_ROLE_NAME_KEYS) {
      expect(typeof names![k] === "string" && (names![k] as string).trim().length > 0, `${lang}: roleNames.${k}`).toBe(true);
    }
    const values = BUILTIN_ROLE_NAME_KEYS.map((k) => names![k] as string);
    expect(new Set(values).size, `${lang}: duplicate built-in names ${JSON.stringify(values)}`).toBe(values.length);
  });

  // The four presets are named for what they allow (view only, can comment, can edit, full access).
  it("uses the expected Japanese names", () => {
    const t = tFor("ja");
    expect(Object.fromEntries(BUILTIN_ROLE_IDS.map((id) => [id, roleDisplayName({ builtin: id }, t)]))).toEqual({
      viewer: "閲覧のみ",
      commenter: "コメント可",
      editor: "編集可",
      moderator: "モデレーター",
      manager: "フルアクセス",
      "access-manager": "アクセス管理者",
      deleter: "削除担当者",
      sharer: "共有担当者",
      "settings-editor": "設定担当者",
      admin: "管理者",
      member: "メンバー",
    });
  });
});

describe("roleDisplayName", () => {
  const ja = tFor("ja");
  const en = tFor("en");

  it("localizes a built-in id", () => {
    expect(roleDisplayName({ builtin: "editor" }, ja)).toBe("編集可");
    expect(roleDisplayName({ builtin: "manager" }, en)).toBe("Full access");
    expect(roleDisplayName({ builtin: "admin" }, en)).toBe("Admin");
  });

  it("never translates or re-cases a custom role, including one spelled like a built-in", () => {
    for (const name of ["proofreader", "commenter", "member", "Viewer", "閲覧者"]) {
      expect(roleDisplayName({ custom: name }, ja), name).toBe(name);
    }
  });

  it("returns an unknown id as-is", () => {
    expect(roleDisplayName({ builtin: "auditor" }, ja)).toBe("auditor");
    expect(roleDisplayName({ builtin: "constructor" }, ja), "prototype keys are not looked up").toBe("constructor");
  });

  it("capRoleName localizes a capability and passes a role name through", () => {
    expect(capRoleName("edit", ja)).toBe("編集可");
    expect(capRoleName("manage", en)).toBe("Full access");
    // The revoke payload's `via` is a custom role name or a capability.
    expect(capRoleName("writer", ja)).toBe("writer");
    expect(capRoleName("toString", ja)).toBe("toString");
  });
});
