import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { LayoutGrid, Plus } from "lucide-react";
import { useEntitlements, useMyCapabilities, useCreateSpace } from "../data/queries";
import { useSession } from "../session/SessionProvider";
import { SELF_HOSTING_GUIDE } from "./product-name";
import { Button } from "../components/ui/button";
import { RenameDialog } from "../ui/dialogs";
import { notify } from "../ui/toast";

/**
 * The empty state for a member with no spaces. Offers "create a space" only when `/me/capabilities`
 * allows it. Otherwise (or if unknown) it says to ask an administrator. Separate so tests can render it
 * without the router.
 */
export function HomeEmpty() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const entitlements = useEntitlements();
  const caps = useMyCapabilities();
  const createSpace = useCreateSpace();
  const { isAdmin } = useSession();
  const [creating, setCreating] = useState(false);
  const canCreate = caps.data?.canCreateSpaces === true;
  return (
    <div className="flex h-full items-center justify-center overflow-y-auto px-6 py-8" data-testid="home-no-spaces">
      <div className="flex max-w-[var(--form-w)] flex-col items-center text-center text-[length:var(--text-ui)] text-fg-dim">
        <LayoutGrid size={32} className="mb-4 text-fg-dim" aria-hidden />
        <h2 className="m-0 text-[length:var(--text-xl)] font-medium text-foreground">{t("home.emptyTitle")}</h2>
        <p className="mb-0 mt-2">{canCreate ? t("home.emptyBodyCreate") : t("home.emptyBody")}</p>
        {canCreate && (
          <Button className="mt-6" onClick={() => setCreating(true)} data-testid="home-create-space">
            <Plus /> {t("home.createSpace")}
          </Button>
        )}
        {/* The setup guide link is shown only to an admin of a self-hosted install, who is likely the
            operator. Missing data (not loaded, or an older server) shows nothing. */}
        {entitlements.data?.selfHosted === true && isAdmin && (
          <p className="mb-0 mt-4">
            <a href={SELF_HOSTING_GUIDE} target="_blank" rel="noreferrer" className="text-[var(--link)] hover:underline" data-testid="home-self-hosting-guide">
              {t("home.emptySelfHostGuide")}
            </a>
          </p>
        )}
      </div>
      <RenameDialog
        open={creating}
        initial=""
        title={t("sidebar.newSpace")}
        label={t("sidebar.spaceName")}
        submitLabel={t("sidebar.createSpace")}
        submitting={createSpace.isPending}
        onClose={() => setCreating(false)}
        // As in the sidebar's dialog: close only on success and show the server's reason on failure.
        onSubmit={(name) => createSpace.mutate(name, {
          onSuccess: (s) => { setCreating(false); if (s) navigate(`/spaces/${s.id}`); },
          onError: (e) => {
            const err = e as { status?: number; code?: string };
            notify.error(err?.status === 403 && err.code === "space_creator"
              ? t("toast.spaceCreateDenied")
              : t("toast.actionFailed"));
            void caps.refetch();
          },
        })}
      />
    </div>
  );
}
