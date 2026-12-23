import { SettingsSection } from "../ui/SettingsSection";
import { PANEL } from "../ui/panel";
import { useEffect, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { KeyRound } from "lucide-react";
import { Button } from "../ui/Button";
import { Input } from "../ui/Input";
import { OneTimeSecret } from "../ui/OneTimeSecret";
import { notify } from "../ui/toast";
import { ApiError } from "../data/apiClient";
import { LoadFailed } from "../ui/LoadFailed";
import { NoticeBand } from "../ui/NoticeBand";
import { startAuthentication } from "@simplewebauthn/browser";
import {
  useMyRecoveryCodes, useMintRecoveryCodes, useRecoveryReauthChallenge, useMyFactors,
} from "../data/queries";
import { browserCanUseFactorKind, proofBeginsOnChoice } from "./factor-kind";
import { useProductName } from "../app/product-name";
import { useIssuerReauth } from "./issuer-reauth";

// The member's own recovery codes. No admin route mints them for someone else. Plaintext appears once, in
// the mint response. Re-authentication offers only the methods the member holds.

/** The ways a member can prove it is them here. Order is the order they are offered. */
export const REAUTH_METHODS = ["totp", "passkey", "password", "issuer"] as const;

/**
 * Picking a passkey starts the ceremony at once (`proofBeginsOnChoice`).
 */
export function pickReauthMethod(
  method: ReauthMethod | null,
  actions: { setMethod: (m: ReauthMethod | null) => void; resetProof: () => void; present: () => void },
): void {
  actions.setMethod(method);
  actions.resetProof();
  if (method && proofBeginsOnChoice(method)) actions.present();
}
export type ReauthMethod = (typeof REAUTH_METHODS)[number];

/** The proofs this member can offer, in display order. */
export function proofsHeld(args: {
  factors: readonly { kind: string; confirmedAt: string | null }[];
  /** From the server. A password is not a factor, so it cannot be derived from the factor list. */
  hasPassword: boolean;
  /** whether this browser supports WebAuthn */
  webauthn: boolean;
  /** from the server: the user signed in through the account issuer and can re-authenticate there */
  issuerReauth?: boolean;
}): ReauthMethod[] {
  const confirmed = (kind: string) => args.factors.some((f) => f.confirmedAt && f.kind === kind);
  const held: Record<ReauthMethod, boolean> = {
    totp: confirmed("totp"),
    // Not offered where the browser has no WebAuthn.
    passkey: confirmed("passkey") && args.webauthn,
    password: args.hasPassword,
    issuer: args.issuerReauth === true,
  };
  return REAUTH_METHODS.filter((m) => held[m]);
}

/** The method to start on: the only one held, or null to show the chooser. */
export function initialMethod(methods: readonly ReauthMethod[]): ReauthMethod | null {
  return methods.length === 1 ? methods[0]! : null;
}

/** Copy that names the product, read only where the issuer method is drawn. */
function IssuerCopy({ k }: { k: string }) {
  const { t } = useTranslation();
  const product = useProductName();
  return <>{t(k, { product })}</>;
}

export function RecoveryReauthForm({
  method, methods, proving, onChange, onPick, busy, passkeyBusy, onSubmit, onPasskey, onCancel,
  prompt, passkeyLabel, submitLabel, issuer,
}: {
  /** the method being proved with, or null while the member is still choosing */
  method: ReauthMethod | null;
  /** The methods offered. With one entry the chooser is skipped. */
  methods: ReauthMethod[];
  proving: { code: string; password: string };
  onChange: (next: { code: string; password: string }) => void;
  onPick: (m: ReauthMethod | null) => void;
  busy: boolean;
  passkeyBusy: boolean;
  onSubmit: () => void;
  onPasskey: () => void;
  onCancel: () => void;
  /**
   * The default copy describes creating recovery codes. Callers that reuse this form for another
   * action, especially a destructive one, must pass their own wording.
   */
  prompt?: string;
  passkeyLabel?: string;
  submitLabel?: string;
  /** State for the issuer method: before the redirect, and after it (`proved`: `onSubmit` sends the grant). */
  issuer?: { proved: boolean; starting: boolean; onStart: () => void };
}) {
  const { t } = useTranslation();
  const NAME: Record<ReauthMethod, ReactNode> = {
    totp: t("account.recoveryReauthTotp"),
    passkey: t("account.recoveryReauthPasskeyName"),
    password: t("account.recoveryReauthPassword"),
    issuer: <IssuerCopy k="account.recoveryReauthIssuer" />,
  };
  // "Use a different method" only makes sense when there was a choice.
  const canGoBack = methods.length > 1;

  return (
    <div className={`flex flex-col gap-2 ${PANEL}`} data-testid="recovery-reauth">
      <p className="m-0 text-xs text-fg-dim" data-testid="recovery-reauth-prompt">{prompt ?? t("account.recoveryReauthPrompt")}</p>

      {method === null ? (
        <div className="flex flex-wrap gap-2" data-testid="recovery-reauth-choices">
          {methods.map((m, i) => (
            <Button key={m} variant={i === 0 ? "primary" : "default"} type="button"
              data-testid={`recovery-reauth-choose-${m}`} onClick={() => onPick(m)}>
              {NAME[m]}
            </Button>
          ))}
          <Button variant="ghost" type="button" onClick={onCancel}>{t("common.cancel")}</Button>
        </div>
      ) : method === "issuer" ? (
        // The account issuer asks for the credentials itself. On return, the grant completes the action.
        <div className="flex flex-col gap-2" data-testid="recovery-reauth-issuer">
          <p className="m-0 text-xs" data-testid="recovery-reauth-issuer-note" role={issuer?.proved ? "status" : undefined}>
            {issuer?.proved ? t("account.recoveryReauthIssuerDone") : <IssuerCopy k="account.recoveryReauthIssuerHint" />}
          </p>
          <div className="flex flex-wrap gap-2">
            {issuer?.proved ? (
              <Button variant="primary" type="button" data-testid="recovery-reauth-submit" disabled={busy} onClick={onSubmit}>
                {submitLabel ?? t("account.recoveryMint")}
              </Button>
            ) : (
              <Button variant="primary" type="button" data-testid="recovery-reauth-issuer-start"
                disabled={busy || !issuer || issuer.starting} onClick={() => issuer?.onStart()}>
                {t("account.recoveryReauthIssuerStart")}
              </Button>
            )}
            {canGoBack && !issuer?.proved && (
              <Button variant="ghost" type="button" data-testid="recovery-reauth-back"
                onClick={() => onPick(null)}>{t("account.recoveryReauthOther")}</Button>
            )}
            <Button variant="ghost" type="button" onClick={onCancel}>{t("common.cancel")}</Button>
          </div>
        </div>
      ) : method === "passkey" ? (
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" type="button" data-testid="recovery-reauth-passkey"
            disabled={busy || passkeyBusy} onClick={onPasskey}>
            {passkeyLabel ?? t("account.recoveryReauthPasskey")}
          </Button>
          {canGoBack && (
            <Button variant="ghost" type="button" data-testid="recovery-reauth-back"
              onClick={() => onPick(null)}>{t("account.recoveryReauthOther")}</Button>
          )}
          <Button variant="ghost" type="button" onClick={onCancel}>{t("common.cancel")}</Button>
        </div>
      ) : (
        <form className="flex flex-col gap-2" onSubmit={(e) => { e.preventDefault(); onSubmit(); }}>
          <label className="flex flex-col gap-1 text-xs text-fg-dim">
            {NAME[method]}
            {method === "totp" ? (
              <Input value={proving.code} onChange={(e) => onChange({ ...proving, code: e.target.value })}
                inputMode="numeric" autoComplete="one-time-code" autoFocus
                placeholder={t("account.factorCodePlaceholder")} data-testid="recovery-reauth-code" />
            ) : (
              <Input type="password" value={proving.password} autoComplete="current-password" autoFocus
                onChange={(e) => onChange({ ...proving, password: e.target.value })}
                data-testid="recovery-reauth-password" />
            )}
          </label>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" type="submit" data-testid="recovery-reauth-submit"
              disabled={busy || (method === "totp" ? !proving.code.trim() : !proving.password)}>
              {submitLabel ?? t("account.recoveryMint")}
            </Button>
            {canGoBack && (
              <Button variant="ghost" type="button" data-testid="recovery-reauth-back"
                onClick={() => onPick(null)}>{t("account.recoveryReauthOther")}</Button>
            )}
            <Button variant="ghost" type="button" onClick={onCancel}>{t("common.cancel")}</Button>
          </div>
        </form>
      )}
    </div>
  );
}

export function RecoveryCodesPanel() {
  const { t } = useTranslation();
  const set = useMyRecoveryCodes();
  const factors = useMyFactors();
  const mint = useMintRecoveryCodes();
  const challenge = useRecoveryReauthChallenge();
  const issuer = useIssuerReauth("recovery-codes");

  /** The set just minted, kept out of the query cache so leaving the screen discards it. */
  const [minted, setMinted] = useState<string[] | null>(null);
  const [proving, setProving] = useState<null | { code: string; password: string }>(null);
  const [method, setMethod] = useState<ReauthMethod | null>(null);

  const remaining = set.data?.remaining ?? 0;
  const low = set.data?.low === true && remaining > 0;
  const enabled = set.data?.enabled !== false;
  // Codes only make sense with a confirmed factor to recover. The server enforces this too (409).
  const hasFactor = (factors.data?.factors ?? []).some((f) => f.confirmedAt);
  const methods = proofsHeld({
    factors: factors.data?.factors ?? [],
    hasPassword: set.data?.hasPassword === true,
    webauthn: browserCanUseFactorKind("passkey"),
    issuerReauth: set.data?.issuerReauth === true,
  });
  const onlyMethod = initialMethod(methods);

  // Back from the account issuer: open the form on the issuer method, ready to mint with the grant.
  useEffect(() => {
    if (issuer.proved) { setProving({ code: "", password: "" }); setMethod("issuer"); }
    else if (issuer.failed) { notify.error(t("account.recoveryReauthIssuerFailed")); issuer.clear(); }
  }, [issuer.proved, issuer.failed]);

  const afterMint = (codes: string[]) => {
    setMinted(codes);
    setProving(null);
    setMethod(null);
    issuer.clear();
    notify.success(t("account.recoveryMinted"));
  };

  const failed = (e: unknown) => {
    // Match on `code` and never on the message text.
    if (e instanceof ApiError && e.code === "reauth_required") return notify.error(t("account.recoveryReauthFailed"));
    if (e instanceof ApiError && e.code === "recovery_no_factors") return notify.error(t("account.recoveryNeedsFactor"));
    if (e instanceof ApiError && e.code === "recovery_disabled") return notify.error(t("account.recoveryDisabled"));
    notify.error(t("account.recoveryMintFailed"));
  };

  const submitProof = async () => {
    if (!proving) return;
    try {
      // Send only the chosen proof, so a half-typed code never rides along with a password.
      const res = await mint.mutateAsync(
        method === "totp" ? { code: proving.code.trim() }
        : method === "password" ? { password: proving.password }
        : method === "issuer" ? { issuerReauth: true }
        : {},
      );
      afterMint(res?.codes ?? []);
    } catch (e) {
      if (method === "issuer") issuer.clear(); // the grant is single-use
      failed(e);
    }
  };

  /** Prove with a key instead: the challenge is a write, then the assertion goes back with the mint. */
  const proveWithPasskey = async () => {
    try {
      const started = await challenge.mutateAsync();
      if (!started?.options) return notify.error(t("account.recoveryReauthFailed"));
      const assertion = await startAuthentication({ optionsJSON: started.options as never });
      afterMint((await mint.mutateAsync({ passkey: assertion }))?.codes ?? []);
    } catch (e) {
      // A dismissed browser prompt also lands here, and a short generic error is enough.
      if (e instanceof ApiError) return failed(e);
      notify.error(t("account.recoveryReauthFailed"));
    }
  };

  // Members who sign in only through the identity provider have no second factor to recover.
  if (factors.data?.appliesToMe === false && !hasFactor) return null;

  return (
    <SettingsSection icon={KeyRound} heading={t("account.recoveryTitle")} testId="recovery-codes-panel"
      description={<span data-testid="recovery-explainer">{t("account.recoveryExplainer")}</span>}>

      {!enabled ? (
        /* Disabled by the operator: no button, since it would always be refused. */
        <p className="text-xs text-fg-dim" data-testid="recovery-disabled">{t("account.recoveryDisabled")}</p>
      ) : minted ? (
        <div className={`flex flex-col gap-2 ${PANEL}`} data-testid="recovery-minted">
          {/* Nothing under the one-time box: storage advice lives in the explainer above. */}
          <OneTimeSecret value={minted.join("\n")} testId="recovery-codes" />
          <Button variant="default" className="self-start" data-testid="recovery-done"
            onClick={() => setMinted(null)}>{t("account.recoverySaved")}</Button>
        </div>
      ) : set.isError ? (
        // A failed fetch must not render as "no recovery codes".
        <LoadFailed testId="recovery-status-failed" onRetry={() => { void set.refetch(); }} />
      ) : (
        <>
          {low ? (
            /* Below the server's threshold the count becomes a prompt to re-mint. It blocks nothing. */
            <NoticeBand kind="info" title={t("account.recoveryRemint")} testId="recovery-low" role="status"
              className="mb-2">
              {t("account.recoveryLow", { count: remaining })}
            </NoticeBand>
          ) : (
            <p className="mb-2 text-xs" data-testid="recovery-status">
              {remaining > 0 ? t("account.recoveryRemaining", { count: remaining }) : t("account.recoveryNone")}
            </p>
          )}
          {!hasFactor ? (
            <p className="text-xs text-fg-dim" data-testid="recovery-needs-factor">{t("account.recoveryNeedsFactor")}</p>
          ) : methods.length === 0 ? (
            /* E.g. passkey-only with no password, in a browser without WebAuthn: no empty chooser. */
            <p className="text-xs text-fg-dim" data-testid="recovery-no-proof">{t("account.recoveryNoProof")}</p>
          ) : proving ? (
            <RecoveryReauthForm method={method} methods={methods} proving={proving} onChange={setProving}
              onPick={(m) => pickReauthMethod(m, {
                setMethod, resetProof: () => setProving({ code: "", password: "" }), present: () => void proveWithPasskey(),
              })}
              busy={mint.isPending} passkeyBusy={challenge.isPending}
              onSubmit={() => void submitProof()} onPasskey={() => void proveWithPasskey()}
              issuer={{ proved: issuer.proved, starting: issuer.starting,
                onStart: () => void issuer.start().then((ok) => { if (!ok) notify.error(t("account.recoveryReauthIssuerFailed")); }) }}
              onCancel={() => { setProving(null); setMethod(null); issuer.clear(); }} />
          ) : (
            <>
              {/* Re-minting uses the same button: the previous set is revoked when a new one is written. */}
              <Button variant={remaining > 0 && !low ? "default" : "primary"} data-testid="recovery-mint"
                onClick={() => { setProving({ code: "", password: "" }); setMethod(onlyMethod); }}>
                {remaining > 0 ? t("account.recoveryRemint") : t("account.recoveryMint")}
              </Button>
              {remaining > 0 && (
                <p className="mt-1 text-xs text-fg-dim" data-testid="recovery-remint-note">
                  {t("account.recoveryRemintNote")}
                </p>
              )}
            </>
          )}
        </>
      )}
    </SettingsSection>
  );
}
