// @vitest-environment happy-dom
import { describe, it, expect, vi } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const locale = (lang: string) =>
  JSON.parse(readFileSync(resolve(import.meta.dirname, `../i18n/locales/${lang}.json`), "utf8")) as Record<string, unknown>;
const lookup = (obj: Record<string, unknown>, key: string): string =>
  key.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj) as string;
let lang = "ja";
const tFor = (l: string) => (k: string) => lookup(locale(l), k) ?? k;

const identityCalls: (string | null)[] = [];
vi.mock("react-i18next", () => ({ useTranslation: () => ({ t: tFor(lang), i18n: { language: lang } }) }));
vi.mock("../data/queries", () => ({ useMemberIdentity: (sub: string | null) => { identityCalls.push(sub); return { data: undefined }; } }));

const { AuthorChip, authorLabel } = await import("./AuthorChip");
const { memberLabel, isDeletedSub } = await import("../ui/principal-label");
const { revisionAuthorLabel } = await import("../history/HistoryPanel");
const { actorLabel } = await import("../notifications/feedLabels");

const TOMB = "wdel_0f1e2d3c-4b5a-4968-8776-655443322110";

function chip(sub: string): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  act(() => { createRoot(host).render(createElement(AuthorChip, { sub })); });
  return host;
}

describe("deleted user label", () => {
  it("has Japanese and English wording", () => {
    expect(lookup(locale("ja"), "common.deletedUser")).toBe("削除されたユーザー");
    expect(lookup(locale("en"), "common.deletedUser")).toBe("Deleted user");
  });

  it("every locale carries the key", () => {
    for (const l of ["de", "en", "es", "fr", "it", "ja", "ko", "nl", "pt-BR", "ru", "uk", "zh-Hans"]) {
      const v = lookup(locale(l), "common.deletedUser");
      expect(typeof v === "string" && v.length > 0, l).toBe(true);
    }
  });

  it("member, author, revision and feed labels use the word", () => {
    expect(isDeletedSub(TOMB)).toBe(true);
    expect(isDeletedSub(`user:${TOMB}`)).toBe(true);
    expect(isDeletedSub("wlocal_1")).toBe(false);
    expect(memberLabel(TOMB, null, "unknown member", "Deleted user")).toBe("Deleted user");
    expect(memberLabel(`user:${TOMB}`, "a stale name", "unknown member", "Deleted user")).toBe("Deleted user");
    expect(memberLabel(TOMB, null, "unknown member"), "falls back to the unknown label without the word").toBe("unknown member");
    expect(authorLabel(TOMB, "Guest", "unknown member", "Deleted user")).toBe("Deleted user");
    expect(revisionAuthorLabel(`user:${TOMB}`, "unknown", "Guest", undefined, "Deleted user")).toBe("Deleted user");
    expect(actorLabel(`user:${TOMB}`, tFor("ja") as never)).toBe("削除されたユーザー");
    expect(actorLabel(`user:${TOMB}`, tFor("en") as never)).toBe("Deleted user");
  });

  it("the chip shows the word with a neutral avatar and no lookup", () => {
    for (const l of ["ja", "en"]) {
      lang = l;
      identityCalls.length = 0;
      const host = chip(TOMB);
      const text = host.textContent ?? "";
      expect(text).toContain(lookup(locale(l), "common.deletedUser"));
      expect(host.innerHTML, "the tombstone is not rendered, even on hover").not.toContain(TOMB);
      expect(host.querySelector('[data-testid="comment-avatar-deleted"]')).not.toBeNull();
      expect(identityCalls.every((s) => s === null), "no identity lookup for a tombstone").toBe(true);
    }
  });

  it("leaves a live member's chip unchanged", () => {
    lang = "en";
    identityCalls.length = 0;
    const host = chip("alice@example.com");
    expect(host.textContent).toContain("alice");
    expect(identityCalls).toContain("alice@example.com");
  });
});
