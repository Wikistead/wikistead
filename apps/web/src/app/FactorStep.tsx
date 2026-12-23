import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { NoticeBand } from "../ui/NoticeBand";
import { OneTimeSecret } from "../ui/OneTimeSecret";
import { QrCode } from "../ui/QrCode";
import { assetUrl } from "../data/apiClient";
import { startRegistration, startAuthentication } from "@simplewebauthn/browser";
import { isServerFault } from "./serverFault";
import { factorKindsPhrase, factorKindName, browserCanUseFactorKind, proofBeginsOnChoice } from "../settings/factor-kind";

// The second-factor step of sign-in. The password was accepted but there is no session yet, only a
// receipt cookie. It lives in the sign-in screen instead of on its own route, since there is no
// principal to guard a route with. The server says whether to present a factor (`required`) or enrol
// one first
// (`enrolment-required`).
/**
 * The proofs offered to the member: the kinds the server sent, minus passkeys when this browser cannot
 * use WebAuthn.
 */
export function doorProofs(kinds: string[] | undefined, webauthn: boolean): string[] {
  // Absent kinds (older server, or `off`) means both.
  const offered = kinds?.length ? kinds : ['totp', 'passkey']
  // Fixed order: authenticator app, then passkey.
  return ['totp', 'passkey'].filter((k) => offered.includes(k) && (k !== 'passkey' || webauthn))
}

/** With a single usable proof, skip the chooser. */
export function doorInitialProof(proofs: readonly string[]): string | null {
  return proofs.length === 1 ? proofs[0]! : null
}

/** Where "create a new set" and "review" lead: the account's security tab. */
export const SECURITY_SETTINGS_PATH = "/settings/account/security";

/**
 * Shown after a recovery code signed the member in: the code is used up and how many remain.
 * The server may issue a replacement code (NIST SP 800-63B-4 §4.2.1.1). Its plaintext exists only in this
 * response and is kept in component state only. When few codes remain (`low`) the primary action is to
 * create a new set, but "later" still continues.
 */
export function RecoveryUsedNotice({ remaining, low, replacement, onRemint, onContinue }: {
  remaining: number; low: boolean; replacement?: string; onRemint: () => void; onContinue: () => void;
}) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-2" data-testid="login-recovery-used">
      <h1 className="mb-1 text-xl font-semibold">{t("auth.recoveryUsedTitle")}</h1>
      <p className="m-0 text-sm text-fg-dim" data-testid="login-recovery-remaining">
        {replacement
          ? t("auth.recoveryReplacedBody", { count: remaining })
          : remaining > 0 ? t("auth.recoveryUsedBody", { count: remaining }) : t("auth.recoveryUsedNone")}
      </p>
      {replacement && (
        <OneTimeSecret value={replacement} testId="login-recovery-replacement"
          note={t("auth.recoveryReplacementNote")} />
      )}
      {low && (
        <NoticeBand kind="info" title={t("auth.recoveryRemintNow")} testId="login-recovery-low" role="status">
          {t("auth.recoveryLowWarning")}
        </NoticeBand>
      )}
      <p className="m-0 text-xs text-fg-dim">{t("auth.recoveryLostDevice")}</p>
      {low ? (
        <>
          <Button variant="primary" className="w-full" onClick={onRemint} data-testid="login-recovery-remint">
            {t("auth.recoveryRemintNow")}
          </Button>
          <Button variant="ghost" className="w-full" onClick={onContinue} data-testid="login-recovery-continue">
            {t("auth.recoveryLater")}
          </Button>
        </>
      ) : (
        <>
          <Button variant="primary" className="w-full" onClick={onContinue} data-testid="login-recovery-continue">
            {t("auth.recoveryContinue")}
          </Button>
          <Button variant="ghost" className="w-full" onClick={onRemint} data-testid="login-recovery-review">
            {t("auth.recoveryReview")}
          </Button>
        </>
      )}
    </div>
  );
}

/** Parses the recovery success body. `null` when the server reported no count (older server). */
export function recoveryFollowUp(body: unknown): RecoveryFollowUp | null {
  const b = body as { recoveryRemaining?: unknown; recoveryLow?: unknown; recoveryReplacement?: unknown; returnTo?: unknown } | null;
  if (!b || typeof b.recoveryRemaining !== "number") return null;
  return {
    remaining: b.recoveryRemaining,
    low: b.recoveryLow === true,
    replacement: typeof b.recoveryReplacement === "string" && b.recoveryReplacement ? b.recoveryReplacement : undefined,
    returnTo: typeof b.returnTo === "string" ? b.returnTo : undefined,
  };
}

type RecoveryFollowUp = { remaining: number; low: boolean; replacement?: string; returnTo?: string };

export function FactorStep(
  { stage, kinds, recovery, returnTo }: {
    stage: "required" | "enrolment-required"; kinds?: string[]; recovery?: boolean; returnTo: string;
  },
) {
  const { t } = useTranslation();
  const [code, setCode] = useState("");
  // The recovery code box sits behind a link: codes are single-use spares, so the factor stays the obvious path.
  const [recovering, setRecovering] = useState(false);
  const [recoveryCode, setRecoveryCode] = useState("");
  /** Set once a recovery code signed the member in. */
  const [recovered, setRecovered] = useState<RecoveryFollowUp | null>(null);
  const [busy, setBusy] = useState(false);
  // A server fault is `unavailable`, never reported as a wrong code.
  const [failed, setFailed] = useState<false | "code" | "badCode" | "recovery" | "unavailable">(false);
  /** The enrolment in progress. The secret and QR `uri` are returned only once, when it starts. */
  const [enrolling, setEnrolling] = useState<{ factorId: string; secret: string; uri: string } | null>(null);
  // Which kinds this workspace accepts. Absent (older server, or `off`) means both.
  const accepts = (kind: string) => !kinds?.length || kinds.includes(kind);
  // Shared with the account panel (factor-kind.ts). Synchronous, with no platform-authenticator probe.
  const webauthn = browserCanUseFactorKind("passkey");
  // Computed once, so "use something else" can return to the chooser (`null`).
  const proofs = doorProofs(kinds, webauthn);
  const [picked, setPicked] = useState<string | null>(() => doorInitialProof(doorProofs(kinds, webauthn)));

  const post = async (path: string, body: unknown) =>
    fetch(assetUrl(path), {
      method: "POST",
      credentials: "include", // sends the receipt. The session cookie comes back on this call
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const arrive = async (res: Response) => {
    const body = (await res.json().catch(() => null)) as { returnTo?: string } | null;
    window.location.href = body?.returnTo || returnTo || "/";
  };

  /**
   * Classifies a failed response by the server's error code (never its message): a rejected code is
   * `badCode`, a server fault is `unavailable`, anything else (e.g. a rate limit) stays generic.
   */
  const classify = async (res: Response | null): Promise<"unavailable" | "badCode" | "code"> => {
    if (isServerFault(res)) return "unavailable";
    const body = await res?.clone().json().catch(() => null) as { code?: string } | null;
    return body?.code === "factor_code_invalid" ? "badCode" : "code";
  };

  const present = async () => {
    if (busy || !code.trim()) return;
    setBusy(true); setFailed(false);
    const res = await post("/auth/local/factor", { code: code.trim(), returnTo }).catch(() => null);
    if (!res?.ok) { setFailed(await classify(res)); setBusy(false); return; }
    await arrive(res);
  };

  /**
   * Spends a recovery code. The server returns one refusal for every cause (wrong code, no set, revoked
   * set, feature off), so there is nothing to classify. On success the session cookie comes back.
   */
  const presentRecovery = async () => {
    if (busy || !recoveryCode.trim()) return;
    setBusy(true); setFailed(false);
    const res = await post("/auth/local/factor/recovery", { code: recoveryCode.trim(), returnTo }).catch(() => null);
    if (!res?.ok) { setFailed(isServerFault(res) ? "unavailable" : "recovery"); setBusy(false); return; }
    const followUp = recoveryFollowUp(await res.clone().json().catch(() => null));
    if (!followUp) { await arrive(res); return; }
    setRecovered(followUp);
    setBusy(false);
  };

  if (recovered) {
    return (
      <RecoveryUsedNotice remaining={recovered.remaining} low={recovered.low} replacement={recovered.replacement}
        // Full navigation either way, since the session cookie is new.
        onRemint={() => { window.location.href = SECURITY_SETTINGS_PATH; }}
        onContinue={() => { window.location.href = recovered.returnTo || returnTo || "/"; }} />
    );
  }

  /** Register a key from here, the same two calls the settings panel makes. */
  const startPasskey = async () => {
    setBusy(true); setFailed(false);
    let started: { factorId: string; options: Record<string, unknown> } | null = null;
    try {
      const res = await post("/auth/local/factor/enrol/passkey", {});
      // Classify here: the catch below also sees a cancelled browser prompt, which is not an outage.
      if (!res.ok) { setFailed(isServerFault(res) ? "unavailable" : "code"); setBusy(false); return; }
      started = await res.json() as { factorId: string; options: Record<string, unknown> };
      const attestation = await startRegistration({ optionsJSON: started.options as never });
      const done = await post(`/auth/local/factor/enrol/${encodeURIComponent(started.factorId)}/passkey`,
        { response: attestation, returnTo });
      if (!done.ok) { setFailed(isServerFault(done) ? "unavailable" : "code"); setBusy(false); return; }
      await arrive(done);
    } catch {
      // Not "unavailable": this also fires when the user cancels the browser's key prompt.
      setFailed("code"); setBusy(false);
    }
  };

  /**
   * Presents a passkey: the server issues the challenge, the browser signs it, and the assertion goes to
   * the same `/auth/local/factor` endpoint as a code. The options must be passed through unchanged.
   */
  const presentPasskey = async () => {
    if (busy) return;
    setBusy(true); setFailed(false);
    try {
      const res = await post("/auth/local/factor/passkey/options", {});
      // Classified before the ceremony, because the catch below also sees a cancelled prompt.
      if (!res.ok) { setFailed(await classify(res)); setBusy(false); return; }
      const { options } = await res.json() as { options: Record<string, unknown> };
      const assertion = await startAuthentication({ optionsJSON: options as never });
      const done = await post("/auth/local/factor", { passkey: assertion, returnTo });
      if (!done.ok) { setFailed(await classify(done)); setBusy(false); return; }
      await arrive(done);
    } catch {
      // A dismissed prompt or missing key: neither an outage nor a wrong code.
      setFailed("code"); setBusy(false);
    }
  };

  const startEnrolment = async () => {
    setBusy(true); setFailed(false);
    const res = await post("/auth/local/factor/enrol", {}).catch(() => null);
    if (!res?.ok) { setFailed(isServerFault(res) ? "unavailable" : "code"); setBusy(false); return; }
    setEnrolling(await res.json() as { factorId: string; secret: string; uri: string });
    setBusy(false);
  };

  const confirmEnrolment = async () => {
    if (busy || !enrolling || !code.trim()) return;
    setBusy(true); setFailed(false);
    const res = await post(`/auth/local/factor/enrol/${encodeURIComponent(enrolling.factorId)}/confirm`,
      { code: code.trim(), returnTo }).catch(() => null);
    if (!res?.ok) { setFailed(await classify(res)); setBusy(false); return; }
    await arrive(res);
  };

  // `unavailable` is about the server, so it sets `aria-describedby` but never `aria-invalid`.
  const errorId = "login-factor-error-band";
  const describedBy = failed ? errorId : undefined;
  const codeInvalid = failed === "code" || failed === "badCode";
  const recoveryInvalid = failed === "recovery";

  const codeBox = (onSubmit: () => void, testId: string) => (
    <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); void onSubmit(); }}>
      <label className="flex flex-col gap-1 text-xs text-fg-dim">
        {t("auth.factorCode")}
        <Input value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric"
          autoComplete="one-time-code" autoFocus disabled={busy}
          placeholder={t("auth.factorCodePlaceholder")}
          aria-describedby={describedBy} aria-invalid={codeInvalid}
          data-testid={`${testId}-code`} />
      </label>
      <Button variant="primary" type="submit" className="w-full" disabled={busy || !code.trim()}
        data-testid={`${testId}-submit`}>
        {busy && <Loader2 size={16} className="animate-spin" />}
        {t("auth.factorContinue")}
      </Button>
    </form>
  );

  return (
    <div className="flex flex-col gap-2" data-testid="login-factor-step">
      {/* This step owns the heading, and hosts hide theirs via `onStage` while it is shown. */}
      <div data-testid="login-factor-heading">
        <h1 className="mb-1 text-xl font-semibold">
          {t(stage === "required" ? "auth.factorTitle" : "auth.factorEnrolTitle")}
        </h1>
        {stage === "required" && (
          <p className="m-0 text-sm text-fg-dim" data-testid="login-factor-body">{t("auth.factorBody")}</p>
        )}
      </div>
      {failed && (
        <NoticeBand id={errorId} kind="danger" title={t("auth.factorErrorTitle")} testId="login-factor-error" role="alert">
          {t(failed === "unavailable" ? "auth.temporarilyUnavailable"
            : failed === "badCode" ? "account.factorCodeWrong"
            // Recovery refusals do not name a cause. See presentRecovery.
            : failed === "recovery" ? "auth.recoveryCodeFailed"
            : "auth.factorFailed")}
        </NoticeBand>
      )}

      {stage === "required" ? (
        <>
          {/* The chooser never shrinks after a refusal: dropping the kind that failed would reveal the cause. */}
          {proofs.length === 0 ? (
            /* The only accepted kind needs WebAuthn, which this browser lacks: explain instead of an empty chooser. */
            <p className="m-0 text-sm text-[var(--danger)]" data-testid="login-factor-unsupported">
              {t("auth.factorNoWebauthn")}
            </p>
          ) : picked === null ? (
            <div className="flex flex-col gap-2" data-testid="login-factor-choices">
              {proofs.map((k, i) => (
                <Button key={k} variant={i === 0 ? "primary" : "default"} className="w-full" type="button"
                  data-testid={`login-factor-choose-${k}`}
                  /* Choosing a passkey starts the ceremony. The click is the user activation it needs. */
                  onClick={() => { setPicked(k); if (proofBeginsOnChoice(k)) void presentPasskey(); }}>
                  {t("auth.factorChoose", { kind: factorKindName(k, t) })}
                </Button>
              ))}
            </div>
          ) : (
            <>
              {picked === "totp" && codeBox(present, "login-factor")}
              {picked === "passkey" && (
                /* Retries the ceremony after the browser prompt was dismissed. */
                <Button variant="primary" className="w-full" disabled={busy}
                  onClick={() => void presentPasskey()} data-testid="login-factor-passkey">
                  {busy && <Loader2 size={16} className="animate-spin" />}
                  {t(failed ? "auth.factorPresentPasskeyAgain" : "auth.factorPresentPasskey")}
                </Button>
              )}
              {proofs.length > 1 && (
                <Button variant="ghost" className="w-full" type="button" data-testid="login-factor-back"
                  onClick={() => setPicked(null)}>{t("auth.factorChooseOther")}</Button>
              )}
            </>
          )}
          {/* Offered only when the member holds a live recovery set. Not gated on `accepts()`: a recovery
              code is not a factor kind, so workspace kind policy does not apply. */}
          {recovery && (recovering ? (
            <form className="flex flex-col gap-2" data-testid="login-recovery-form"
              onSubmit={(e) => { e.preventDefault(); void presentRecovery(); }}>
              {/* Explains before the input that a code works once. */}
              <p className="m-0 text-sm text-fg-dim" data-testid="login-recovery-warning">
                {t("auth.recoveryCodeWarning")}
              </p>
              <label className="flex flex-col gap-1 text-xs text-fg-dim">
                {t("auth.recoveryCode")}
                <Input value={recoveryCode} onChange={(e) => setRecoveryCode(e.target.value)}
                  autoComplete="one-time-code" autoFocus disabled={busy}
                  placeholder={t("auth.recoveryCodePlaceholder")}
                  aria-describedby={describedBy} aria-invalid={recoveryInvalid}
                  data-testid="login-recovery-code" />
              </label>
              <Button variant="primary" type="submit" className="w-full"
                disabled={busy || !recoveryCode.trim()} data-testid="login-recovery-submit">
                {busy && <Loader2 size={16} className="animate-spin" />}
                {t("auth.recoveryCodeSubmit")}
              </Button>
            </form>
          ) : (
            <button type="button" className="self-start text-xs underline text-fg-dim"
              onClick={() => setRecovering(true)} data-testid="login-recovery-open">
              {t("auth.recoveryCodeOpen")}
            </button>
          ))}
        </>
      ) : enrolling ? (
        <>
          <p className="m-0 text-sm text-fg-dim">{t("auth.factorEnrolHint")}</p>
          {/* Draw the server-built URI as-is so the QR and the typed key always match. */}
          <QrCode value={enrolling.uri} testId="login-factor-qr" />
          <span hidden data-testid="login-factor-uri">{enrolling.uri}</span>
          <OneTimeSecret value={enrolling.secret} testId="login-factor-secret" grouped
            note={t("auth.factorSecretNote")} />
          {codeBox(confirmEnrolment, "login-factor-enrol")}
        </>
      ) : (
        <>
          {/* Lets members who had not enrolled before the requirement was enabled set up a factor.
              It lists only the kinds this workspace accepts. */}
          <p className="m-0 text-sm text-fg-dim" data-testid="login-factor-prompt">
            {t("auth.factorEnrolPrompt", { kinds: factorKindsPhrase(kinds, t, "setup") })}
          </p>
          {accepts("totp") && (
            <Button variant="primary" className="w-full" disabled={busy}
              onClick={() => void startEnrolment()} data-testid="login-factor-enrol-start">
              {busy && <Loader2 size={16} className="animate-spin" />}
              {t("auth.factorEnrolStart")}
            </Button>
          )}
          {accepts("passkey") && webauthn && (
            <Button variant={accepts("totp") ? "default" : "primary"} className="w-full" disabled={busy}
              onClick={() => void startPasskey()} data-testid="login-factor-enrol-passkey">
              {busy && <Loader2 size={16} className="animate-spin" />}
              {t("auth.factorEnrolPasskey")}
            </Button>
          )}
          {/* Explain the lockout when passkeys are the only option and the browser lacks WebAuthn. */}
          {!accepts("totp") && !webauthn && (
            <p className="m-0 text-sm text-[var(--danger)]" data-testid="login-factor-unsupported">
              {t("auth.factorNoWebauthn")}
            </p>
          )}
        </>
      )}
    </div>
  );
}
