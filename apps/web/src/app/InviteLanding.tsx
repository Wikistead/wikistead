import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import { LoadFailed } from "../ui/LoadFailed";
import { AuthCard, OrDivider } from "./AuthCard";
import { ProviderMark } from "./ProviderMark";
import { SetPasswordForm } from "./SetPasswordForm";
import { connectionButtonText, connectionStartUrl, useLoginOptions, type LoginConnection } from "./LoginScreen";
import { useInviteDoors } from "../data/queries";
import { useProductName } from "./product-name";
import { mailFor } from "../data/mail-claims";
import { roleDisplayName } from "../settings/role-nouns";
import { LoadingRows } from "../ui/Skeleton";

// Invite acceptance. The ?token is opaque, so the server says how the invite can be accepted. Any
// sign-in method the workspace currently offers is allowed, whatever it offered when the invite went out.

export function InviteLanding() {
  const { t } = useTranslation();
  // Approval required: provider sign-in returns here with `?requested=1`, and the password form reports it
  // in place. The page says the request went to administrators. The flag grants nothing.
  const [requested, setRequested] = useState(() => new URLSearchParams(window.location.search).get("requested") === "1");
  const productName = useProductName(); // for the "{product} account" option
  const token = new URLSearchParams(window.location.search).get("token") ?? "";
  // A server fault sets `isError` (retry). Only `null` means the link is invalid.
  const doors = useInviteDoors(token);
  const options = useLoginOptions();
  const mail = mailFor(options.status === "success" && options.mailOff);
  // The same start URL the login screen uses (SAML has its own route), plus the token.
  const inviteStart = (conn: LoginConnection) => connectionStartUrl(conn, "/", token);
  const d = doors.data;
  let body: React.ReactNode;
  if (requested) {
    return (
      <AuthCard testId="invite-card">
        <h1 className="mb-2 text-xl font-semibold">{t("auth.inviteLinkRequestedTitle")}</h1>
        <p className="m-0 text-sm text-fg-dim" data-testid="invite-link-requested">{t(mail.key("auth.inviteLinkRequested"))}</p>
      </AuthCard>
    );
  }
  if (!token || (doors.isSuccess && d === null)) {
    body = <p className="text-sm text-fg-dim" data-testid="invite-invalid">{t("auth.inviteInvalid")}</p>;
  } else if (doors.isError) {
    // A server failure shows the retry message instead of "invalid link".
    body = <LoadFailed testId="invite-unavailable" variant="inline" onRetry={() => void doors.refetch()} />;
  } else if (!d) {
    body = <LoadingRows />;
  } else if (!d.password && d.connections.length === 0) {
    body = <p className="text-sm text-fg-dim" data-testid="invite-no-door">{t("auth.inviteNoDoor")}</p>;
  } else {
    body = (
      <>
        <p className="mb-4 text-sm text-fg-dim">{t("auth.inviteChooseBody")}</p>
        {d.connections.length > 0 && (
          <div className="flex flex-col gap-2">
            {d.connections.map((c) => (
              <Button key={c.id || c.kind} variant={d.password || d.connections.length > 1 ? "default" : "primary"} className="w-full"
                data-testid={`invite-door-${c.kind}`}
                onClick={() => { window.location.href = inviteStart(c); }}>
                {c.brand && <ProviderMark preset={c.brand} />}
                {connectionButtonText(c, t, productName)}
              </Button>
            ))}
          </div>
        )}
        {d.password && (
          <>
            {d.connections.length > 0 && <OrDivider label={t("auth.inviteOrPassword")} />}
            <div data-testid="invite-door-password">
              <SetPasswordForm token={token} mode="accept" needsCode={d.passwordNeedsCode === true} email={d.email} askEmail={d.kind === "link"}
                onDone={(r) => { if (r?.pending) setRequested(true); else window.location.href = "/"; }} />
            </div>
          </>
        )}
      </>
    );
  }
  // Who invited the user, to which workspace, with which role. Built-in roles are localized. Custom roles
  // (or an older server that does not say) are shown as sent.
  const role = d?.role
    ? roleDisplayName(d.roleKind === "builtin" ? { builtin: d.role } : { custom: d.role }, t)
    : "";
  const context = d?.workspace
    ? d.inviter
      ? t("auth.inviteFrom", { inviter: d.inviter, workspace: d.workspace, role })
      : t("auth.inviteFromWorkspace", { workspace: d.workspace, role })
    : null;
  return (
    <AuthCard testId="invite-card">
      <h1 className="mb-1 text-xl font-semibold">{t("auth.inviteTitle")}</h1>
      {context && <p className="mb-1 text-sm" data-testid="invite-context">{context}</p>}
      {d?.email && <p className="mb-4 text-sm text-fg-dim" data-testid="invite-email">{t("auth.inviteAs", { email: d.email })}</p>}
      {/* Shown before sign-in: the link needs a verified address, possibly from certain domains. */}
      {d?.kind === "link" && (
        <p className="mb-4 text-sm text-fg-dim" data-testid="invite-link-domains">
          {d.allowedDomains && d.allowedDomains.length > 0
            ? t("auth.inviteLinkDomains", { domains: d.allowedDomains.map((x) => `@${x}`).join(", ") })
            : t("auth.inviteLinkAnyVerified")}
          {d.requireApproval && <> {t("auth.inviteLinkApproval")}</>}
        </p>
      )}
      {!context && !d?.email && d?.kind !== "link" && <div className="mb-4" />}
      {body}
    </AuthCard>
  );
}
