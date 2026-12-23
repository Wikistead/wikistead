import { describe, it, expect } from "vitest";
import ja from "../i18n/locales/ja.json";
import en from "../i18n/locales/en.json";
import { GRANTABLE, GRANTABLE_FOR, MODERATION_ADDON_ON } from "./SpaceMembersTab";
import { presetLabel } from "./role-nouns";

// The space picker offers four presets in order (Can view, Can comment, Can edit, Full access), with
// moderation as an add-on on Can edit, stored as a single `moderate` row.
type Dict = Record<string, unknown>;
const tFor = (loc: Dict) => (k: string, o?: Record<string, unknown>) => {
  let s = k.split(".").reduce<unknown>((acc, p) => (acc as Dict | undefined)?.[p], loc) as string | undefined ?? k;
  for (const [key, v] of Object.entries(o ?? {})) s = s.replace(`{{${key}}}`, String(v));
  return s;
};

describe("the four presets", () => {
  it("are offered in ladder order, with no moderator peer", () => {
    expect(GRANTABLE).toEqual(["view", "comment", "edit", "manage"]);
    expect(GRANTABLE).not.toContain("moderate");
  });

  it("the access manager gets every preset below Full access, Can comment included", () => {
    expect(GRANTABLE_FOR(false)).toEqual(["view", "comment", "edit"]);
  });

  it("read 閲覧のみ / コメント可 / 編集可 / フルアクセス in Japanese", () => {
    expect(GRANTABLE.map((c) => presetLabel(c, tFor(ja as Dict)))).toEqual(["閲覧のみ", "コメント可", "編集可", "フルアクセス"]);
    expect(GRANTABLE.map((c) => presetLabel(c, tFor(en as Dict)))).toEqual(["Can view", "Can comment", "Can edit", "Full access"]);
  });
});

describe("moderation is an add-on on Can edit", () => {
  it("is attached to Can edit", () => {
    expect(MODERATION_ADDON_ON).toBe("edit");
  });

  it("a held moderate row reads as Can edit plus the add-on, never as a peer role", () => {
    expect(presetLabel("moderate", tFor(ja as Dict))).toBe("編集可 ＋ モデレーター");
    expect(presetLabel("moderate", tFor(en as Dict))).toBe("Can edit + Moderator");
  });
});
