import type { TFunction } from "i18next";

/**
 * Label for a second factor (row names, toasts). Unknown kinds get a neutral noun so they never pass as
 * one of the real ones.
 */
export function factorKindName(kind: string | null | undefined, t: TFunction): string {
  switch (kind) {
    case "totp": return t("account.factorKindTotp");
    case "passkey": return t("account.factorKindPasskey");
    default: return t("account.factorKindOther");
  }
}

/**
 * A kind inside a sentence: `setup` is what you install ("an authenticator app"), `presented` is what you
 * present ("a code from your authenticator app"). Articles live in the locale strings.
 */
export type FactorNounShape = "setup" | "presented";

export function factorKindPhrase(kind: string | null | undefined, t: TFunction, shape: FactorNounShape): string {
  const key = kind === "totp" || kind === "passkey" ? kind : "other";
  const suffix = key === "other" ? "Other" : key === "totp" ? "Totp" : "Passkey";
  return t(`account.factor${shape === "setup" ? "Setup" : "Presented"}${suffix}`);
}

/**
 * The accepted kinds joined into one phrase, so a sentence never asks for a factor the workspace refuses.
 * An empty or absent list means every kind, as for an older server.
 */
export const ALL_FACTOR_KINDS = ["passkey", "totp"] as const;

export function factorKindsPhrase(
  kinds: readonly string[] | null | undefined, t: TFunction, shape: FactorNounShape,
): string {
  const named = (kinds?.length ? kinds : ALL_FACTOR_KINDS).filter((k) => k);
  const names = named.map((k) => factorKindPhrase(k, t, shape));
  if (names.length <= 1) return names[0] ?? factorKindPhrase(null, t, shape);
  return names.slice(0, -1).join(t("account.factorKindListSep")) + t("account.factorKindOr") + names[names.length - 1];
}

/**
 * Kinds a stance allows to be offered. Not the server's per-row rule (which also checks the passkey's
 * host), so don't use it to decide whether a row counts.
 */
export function acceptedFactorKinds(stance: string | null | undefined): readonly string[] {
  return stance === "passkey" || stance === "totp" ? [stance] : ALL_FACTOR_KINDS;
}

/**
 * Synchronous check only. The platform-authenticator probe is about built-in readers, and a device without
 * one can still use a USB security key.
 */
export function browserCanUseFactorKind(kind: string): boolean {
  if (kind === "passkey") return typeof window !== "undefined" && "PublicKeyCredential" in window;
  return true;
}

/**
 * A passkey ceremony needs no form, so choosing it starts it (the choice is the user activation). A code
 * needs a field first.
 */
export function proofBeginsOnChoice(kind: string): boolean {
  return kind === "passkey";
}
