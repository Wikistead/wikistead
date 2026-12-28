import { useState } from "react";
import { useTranslation } from "react-i18next";
import { Unlink } from "lucide-react";
import { useMemberIdentityLinks, useAdminUnlinkMemberIdentity, type MemberIdentityLink } from "../data/queries";
import { connectionName } from "../app/LoginScreen";
import { useProductName } from "../app/product-name";
import { ListRow, ListBox } from "../ui/list-rows";
import { IconButton } from "../ui/Button";
import { ConfirmDialog } from "../ui/dialogs";
import { notify } from "../ui/toast";
import { ApiError } from "../data/apiClient";
import { LoadingRows } from "../ui/Skeleton";

// A member's linked identities. The primary source is shown so an empty list does not read as "no way to
// sign in". Unlinking is confirmed since it acts on someone else's account.
export function MemberIdentityLinksSection({ sub, name }: { sub: string; name: string }) {
  const { t, i18n } = useTranslation();
  const product = useProductName();
  const q = useMemberIdentityLinks(sub, true);
  const unlink = useAdminUnlinkMemberIdentity(sub);
  const [confirming, setConfirming] = useState<MemberIdentityLink | null>(null);

  if (q.isLoading) {
    return <LoadingRows testid="member-identities-loading" className="p-2" />;
  }
  if (q.isError || !q.data) {
    return <div className="p-2 text-xs text-fg-dim" data-testid="member-identities-error">{t("members.identitiesLoadFailed")}</div>;
  }

  const { primaryIdentitySource, links } = q.data;
  // Never show the raw `identitySource` enum. Anything other than 'local' is shown as the identity
  // provider, matching `memberStatusKeys`.
  const primarySourceLabel = primaryIdentitySource === "local" ? t("members.identitiesSourceLocal") : t("members.identitiesSourceIdp");
  const nameOf = (link: MemberIdentityLink) =>
    link.connectionName ? connectionName({ id: link.connectionId, ...link.connectionName }, t, product) : t("members.identitiesConnectionGone");

  const doUnlink = () => {
    if (!confirming) return;
    const link = confirming;
    setConfirming(null);
    unlink.mutate(link.linkId, {
      onSuccess: () => notify.success(t("members.identitiesUnlinkDone")),
      onError: (e: unknown) => {
        if (e instanceof ApiError && e.code === "last_way_in") {
          return notify.error(t("members.identitiesUnlinkLastWayIn", { name }));
        }
        if (e instanceof ApiError && e.code === "reset_self") {
          return notify.error(t("members.identitiesUnlinkSelfRefused"));
        }
        notify.error(t("members.identitiesUnlinkFailed"));
      },
    });
  };

  return (
    <div className="flex flex-col gap-1 rounded-md bg-panel-2 p-2 text-xs" data-testid="member-identities-section">
      <div className="text-fg-dim">{t("members.identitiesPrimarySource", { source: primarySourceLabel })}</div>
      {links.length === 0 ? (
        <div className="text-fg-dim">{t("members.identitiesEmpty")}</div>
      ) : (
        <ListBox>
          {links.map((link) => (
            <ListRow key={link.linkId} className="justify-between" data-testid="member-identity-link-row">
              <span className="flex items-center gap-1.5">
                {nameOf(link)}
                {link.connectionName && !link.connectionEffective ? (
                  <span className="text-fg-dim" data-testid="member-identity-link-inactive">
                    {t("members.identityLinkInactive")}
                  </span>
                ) : null}
              </span>
              <span className="flex items-center gap-2">
                <span className="text-fg-dim">{new Date(link.linkedAt).toLocaleDateString(i18n.language)}</span>
                <IconButton aria-label={t("members.identitiesUnlink")} data-testid="member-identity-unlink"
                  variant="danger" disabled={unlink.isPending} onClick={() => setConfirming(link)}>
                  <Unlink size={12} />
                </IconButton>
              </span>
            </ListRow>
          ))}
        </ListBox>
      )}
      <ConfirmDialog
        open={confirming !== null}
        confirmTestId="member-identity-unlink-confirm"
        title={t("members.identitiesUnlinkTitle")}
        message={confirming ? t("members.identitiesUnlinkConfirm", { name, connection: nameOf(confirming) }) : ""}
        confirmLabel={t("members.identitiesUnlink")}
        onClose={() => setConfirming(null)}
        onConfirm={doUnlink}
      />
    </div>
  );
}
