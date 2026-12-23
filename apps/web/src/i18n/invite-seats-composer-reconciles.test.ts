// The invite composer's shortfall total includes pending invites, so the `...WithPending` variants
// (used when `pendingInvitesCount > 0`) name the pending count next to the total. Expected words are
// hardcoded per locale so the test does not read them from the files under test.
import { describe, it, expect } from "vitest";
import de from "./locales/de.json";
import en from "./locales/en.json";
import es from "./locales/es.json";
import fr from "./locales/fr.json";
import itLocale from "./locales/it.json";
import ja from "./locales/ja.json";
import ko from "./locales/ko.json";
import nl from "./locales/nl.json";
import ptBR from "./locales/pt-BR.json";
import ru from "./locales/ru.json";
import uk from "./locales/uk.json";
import zhHans from "./locales/zh-Hans.json";

const LOCALES: Record<string, Record<string, unknown>> = {
  de, en, es, fr, it: itLocale, ja, ko, nl, "pt-BR": ptBR, ru, uk, "zh-Hans": zhHans,
};

// A word or stem for "pending" per locale, matching the sibling `pendingInvitesSeatNotice` copy.
const PENDING_WORD: Record<string, string> = {
  de: "ausstehend", en: "pending", es: "pendiente", fr: "attente", it: "sospeso",
  ja: "保留中", ko: "보류", nl: "openstaande", "pt-BR": "pendente", ru: "ожида",
  uk: "очіку", "zh-Hans": "待处理",
};

// Which of the three parts (token, count, word) a WithPending string is missing.
function namesPending(lng: string, v: string): string[] {
  const failed: string[] = [];
  if (!v.includes("{{pending}}")) failed.push("token");
  if (!v.includes("{{count}}")) failed.push("count");
  // Prose only (tokens stripped): en's token literally spells "{{pending}}".
  if (!v.replace(/\{\{\w+\}\}/g, "").includes(PENDING_WORD[lng]!)) failed.push("word");
  return failed;
}

function members(lng: string): Record<string, string> {
  return LOCALES[lng]!["members"] as Record<string, string>;
}

describe("the invite shortfall headline names pending invites in every locale", () => {
  for (const lng of Object.keys(LOCALES)) {
    const m = members(lng);
    // ja has only `_other`. The other locales also check `_one`.
    const withPendingKeys = lng === "ja"
      ? ["inviteSeatsNeededWithPending_other"]
      : ["inviteSeatsNeededWithPending_one", "inviteSeatsNeededWithPending_other"];
    const noRecipientWithPendingKeys = lng === "ja"
      ? ["inviteSeatsNeededNoRecipientWithPending_other"]
      : ["inviteSeatsNeededNoRecipientWithPending_one", "inviteSeatsNeededNoRecipientWithPending_other"];

    for (const key of [...withPendingKeys, ...noRecipientWithPendingKeys]) {
      it(`has a non-empty ${lng} ${key}`, () => {
        expect(m[key], `${lng} is missing members.${key}`).toBeTruthy();
        expect(m[key]!.length, `${lng} members.${key} is empty`).toBeGreaterThan(0);
      });

      it(`names the pending count in ${lng} ${key}, distinctly from the total`, () => {
        const v = m[key]!;
        const failed = namesPending(lng, v);
        expect(failed, `${lng} members.${key} dropped the {{pending}} count :: ${v}`).not.toContain("token");
        expect(failed, `${lng} members.${key} dropped the {{count}} total :: ${v}`).not.toContain("count");
        // Checked on the prose with tokens stripped, since en's token itself spells "pending".
        expect(failed, `${lng} members.${key} lost the "pending" wording :: ${v}`).not.toContain("word");
      });
    }
  }

  // Mutations of the en copy must be detected by `namesPending`.
  const shipped = en.members.inviteSeatsNeededWithPending_other;

  it("accepts the current en copy", () => {
    expect(namesPending("en", shipped)).toEqual([]);
  });

  it("detects a missing {{pending}} interpolation", () => {
    const mutated = shipped.replace("{{pending}}", "");
    expect(mutated, "the mutation did not apply").not.toBe(shipped);
    expect(namesPending("en", mutated)).toContain("token");
  });

  it("detects a missing pending word when the token remains", () => {
    const mutated = shipped.replace(new RegExp(`(?<!\\{\\{)${PENDING_WORD.en!}(?!\\}\\})`), "");
    expect(mutated, "the mutation did not apply").not.toBe(shipped);
    expect(mutated, "the token is kept").toContain("{{pending}}");
    expect(namesPending("en", mutated)).toEqual(["word"]);
  });
});
