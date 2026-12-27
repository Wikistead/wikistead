import { useEffect } from "react";
import { useParams } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useSignInTestResult, SIGN_IN_TEST_CHANNEL, type SignInTestMatch } from "../data/signInTestApi";
import { SettingsSection } from "../ui/SettingsSection";
import { NoticeBand } from "../ui/NoticeBand";
import { Button } from "../ui/Button";
import { LoadingRows } from "../ui/Skeleton";

// Result of a test sign-in (in its own tab): success or why not, and the claims a real sign-in would use,
// never a token. Only the session that started the test can read it.
export function AdminSignInTestResult() {
  const { t } = useTranslation();
  const { resultId = "" } = useParams();
  const result = useSignInTestResult(resultId);

  // Tell the sign-in methods tab to refresh "last tested". A channel, because the tab was opened
  // without an opener so the IdP page could not reach back.
  useEffect(() => {
    if (!result.data) return;
    try {
      const ch = new BroadcastChannel(SIGN_IN_TEST_CHANNEL);
      ch.postMessage({ ok: result.data.ok });
      ch.close();
    } catch { /* no BroadcastChannel: the tab refreshes on its own staleTime */ }
  }, [result.data]);

  const matchText = (m: SignInTestMatch): string =>
    m.kind === "member" ? t(m.deactivated ? "signInTest.matchMemberDeactivated" : "signInTest.matchMember", { name: m.displayName ?? m.email ?? "" })
    : m.kind === "auto_enrol" ? t("signInTest.matchAutoEnrol")
    : m.kind === "not_member" ? t("signInTest.matchNotMember")
    : m.reason === "email_required" ? t("signInTest.matchEmailRequired")
    : m.reason === "address_taken" ? t("signInTest.matchAddressTaken")
    : t("signInTest.matchReserved");

  const d = result.data;
  return (
    <SettingsSection testId="sign-in-test-result" heading={t("signInTest.resultTitle")} description={t("signInTest.resultBody")}>
      {result.isPending && <LoadingRows />}
      {result.isError && <p className="text-sm text-fg-dim" data-testid="sign-in-test-missing">{t("signInTest.resultMissing")}</p>}
      {d && (
        <div className="flex flex-col gap-3">
          {/* Two literal kinds so the notice-band scan can read them. */}
          {d.ok ? (
            <NoticeBand kind="info" title={t("signInTest.resultOk")} testId="sign-in-test-verdict">
              {d.connectionName ?? (d.kind === "saml" ? t("adminAuth.methodSaml") : "")}
            </NoticeBand>
          ) : (
            <NoticeBand kind="danger" title={t("signInTest.resultFailed")} testId="sign-in-test-verdict">
              {d.connectionName ?? (d.kind === "saml" ? t("adminAuth.methodSaml") : "")}
              {d.error && <div className="mt-1 break-words font-mono text-xs" data-testid="sign-in-test-error">{d.error}</div>}
            </NoticeBand>
          )}
          {d.claims && (
            <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1 text-sm" data-testid="sign-in-test-claims">
              <dt className="text-fg-dim">{t("signInTest.claimSub")}</dt><dd className="m-0 break-all font-mono text-xs">{d.claims.sub}</dd>
              <dt className="text-fg-dim">{t("signInTest.claimEmail")}</dt><dd className="m-0 break-all">{d.claims.email ?? t("signInTest.none")}</dd>
              <dt className="text-fg-dim">{t("signInTest.claimEmailVerified")}</dt>
              <dd className="m-0">{d.claims.emailVerified === null ? t("signInTest.notSent") : d.claims.emailVerified ? t("signInTest.yes") : t("signInTest.no")}</dd>
              <dt className="text-fg-dim">{t("signInTest.claimName")}</dt><dd className="m-0">{d.claims.name ?? t("signInTest.none")}</dd>
              <dt className="text-fg-dim">{t("signInTest.claimGroups")}</dt>
              <dd className="m-0">
                {d.claims.groups.length ? d.claims.groups.join(", ") : t("signInTest.none")}
                {d.claims.groups.length > 0 && !d.claims.groupsTrusted && (
                  <span className="block text-xs text-[var(--state-warning-fg)]" data-testid="sign-in-test-groups-untrusted">{t("signInTest.groupsUntrusted")}</span>
                )}
              </dd>
              <dt className="text-fg-dim">{t("signInTest.claimMatch")}</dt><dd className="m-0" data-testid="sign-in-test-match">{matchText(d.claims.match)}</dd>
            </dl>
          )}
          <p className="m-0 text-xs text-fg-dim">{t("signInTest.nothingCreated")}</p>
          <div className="flex gap-2">
            <Button variant="default" size="sm" onClick={() => window.close()}>{t("signInTest.close")}</Button>
            <a href="/admin/auth" className="self-center text-sm underline underline-offset-2">{t("signInTest.backToMethods")}</a>
          </div>
        </div>
      )}
    </SettingsSection>
  );
}
