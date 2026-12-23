// @vitest-environment happy-dom
// Invitation and member rows show an "undeliverable mail" mark with the same wording for every cause
// (no reason, source or time). The lists carrying the flag are admin-only on the server.
import { describe, it, expect } from "vitest";
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { memberStatusKeys, InviteUndeliverableMark, MemberStatusIcons } from "./member-status";
import { TooltipProvider } from "../components/ui/tooltip";
import type { Member } from "../data/membersApi";
import en from "../i18n/locales/en.json";
import ja from "../i18n/locales/ja.json";
import de from "../i18n/locales/de.json";
import es from "../i18n/locales/es.json";
import fr from "../i18n/locales/fr.json";
import it_ from "../i18n/locales/it.json";
import ko from "../i18n/locales/ko.json";
import nl from "../i18n/locales/nl.json";
import ptBR from "../i18n/locales/pt-BR.json";
import ru from "../i18n/locales/ru.json";
import uk from "../i18n/locales/uk.json";
import zh from "../i18n/locales/zh-Hans.json";

const base = { identitySource: "local", hasPassword: true, deactivatedAt: null, pendingScimRemovalAt: null } as const;

describe("the member row", () => {
  it("shows the mark only when the server flags the address as undeliverable", () => {
    expect(memberStatusKeys({ ...base, mailUndeliverable: true })).toContain("undeliverable");
    expect(memberStatusKeys({ ...base, mailUndeliverable: false })).not.toContain("undeliverable");
    expect(memberStatusKeys({ ...base })).not.toContain("undeliverable");
  });

  it("appears alongside the other status marks", () => {
    const keys = memberStatusKeys({ ...base, deactivatedAt: "2026-09-01T00:00:00Z", mailUndeliverable: true });
    expect(keys).toEqual(expect.arrayContaining(["local", "deactivated", "undeliverable"]));
  });

  it("renders as a labelled mark", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => { root.render(createElement(TooltipProvider, null, createElement(MemberStatusIcons, { member: { sub: "s", ...base, mailUndeliverable: true } as unknown as Member }))); });
    const mark = host.querySelector('[data-testid="member-status-undeliverable"]');
    expect(mark).not.toBeNull();
    expect(mark!.getAttribute("aria-label")).toBe("members.status.undeliverable");
    await act(async () => { root.unmount(); });
  });
});

describe("the invitation row", () => {
  it("has the same mark under its own test id", async () => {
    const host = document.createElement("div");
    const root = createRoot(host);
    await act(async () => { root.render(createElement(TooltipProvider, null, createElement(InviteUndeliverableMark))); });
    expect(host.querySelector('[data-testid="invite-undeliverable"]')?.getAttribute("aria-label")).toBe("members.status.undeliverable");
    await act(async () => { root.unmount(); });
  });
});

describe("the words", () => {
  it("every locale has the message, and it names no reason", () => {
    const all = { en, ja, de, es, fr, it: it_, ko, nl, "pt-BR": ptBR, ru, uk, "zh-Hans": zh } as unknown as Record<string, { members: { status: Record<string, string> } }>;
    for (const [name, loc] of Object.entries(all)) expect(loc.members.status.undeliverable, name).toBeTruthy();
    expect(en.members.status.undeliverable).toBe("Mail to this address could not be delivered");
    expect(en.members.status.undeliverable).not.toMatch(/bounc|complain|spam|suppress|invalid|reject/i);
  });
});
