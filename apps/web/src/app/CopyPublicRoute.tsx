// The destination of "Copy to my workspace": a signed-in member arrives with `?source=<public page>`,
// picks a space, and POST /public-copy copies it after checking both the source and the destination.
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate, useSearchParams } from "react-router-dom";
import { AppShell } from "./AppShell";
import { useSpacesPage, usePublicCopyPreview, useCopyPublicPage, type Space } from "../data/queries";
import { Button } from "../ui/Button";
import { Select } from "../ui/Select";
import { FullPageLoader } from "../ui/FullPageLoader";
import { LoadFailed } from "../ui/LoadFailed";
import { NotFoundState } from "../ui/NotFoundState";
import { notify } from "../ui/toast";
import { problemToast } from "../data/problem-message";
import { PANEL } from "../ui/panel";

const statusOf = (err: unknown): number | undefined => (err as { status?: number } | null)?.status;

export function CopyPublicRoute() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const source = params.get("source") ?? "";

  const preview = usePublicCopyPreview(source);
  const spaces = useSpacesPage();
  // Spaces the member can create pages in. The server checks again.
  const editable = (spaces.data?.spaces ?? []).filter((sp) => sp.capability === "edit" || sp.capability === "manage");
  const [picked, setPicked] = useState("");
  const spaceId = picked || editable[0]?.id || "";

  const [gone, setGone] = useState(false);
  const copy = useCopyPublicPage();
  const submit = () => copy.mutate({ source, spaceId, lang: i18n.language }, {
    onSuccess: (r) => {
      notify.success(t("copyPublic.done"));
      if (r?.pageId) navigate(`/p/${r.pageId}`, { replace: true });
    },
    onError: (err) => {
      // The source is no longer copyable: same message as a bad link. Other failures explain in a toast.
      if (statusOf(err) === 404) setGone(true);
      else problemToast(t)(err);
    },
  });

  const spaceTitle = (sp: Space) => sp.name || t("sidebar.untitledSpace");
  // A failure other than 404 is a server problem, so do not report "cannot be copied".
  if (preview.isError && statusOf(preview.error) !== 404) return <AppShell><LoadFailed testId="copy-public-failed" variant="page" onRetry={() => { void preview.refetch(); }} /></AppShell>;
  if (source === "" || gone || preview.isError) return <AppShell><NotFoundState data-testid="copy-public-not-found" message={t("copyPublic.notFound")} /></AppShell>;
  if (spaces.isError) return <AppShell><LoadFailed testId="copy-public-spaces-failed" variant="page" onRetry={() => { void spaces.refetch(); }} /></AppShell>;
  if (preview.isPending || spaces.isPending) return <AppShell><FullPageLoader /></AppShell>;

  return (
    <AppShell>
      <div className="mx-auto w-full max-w-[560px] p-6" data-testid="copy-public">
        <h1 className="mb-2 mt-0 text-lg font-semibold">{t("copyPublic.title")}</h1>
        <p className="mb-4 mt-0 text-sm text-fg-dim [overflow-wrap:anywhere]" data-testid="copy-public-body">
          {t("copyPublic.body", { title: preview.data?.title || t("common.untitled") })}
        </p>
        {editable.length === 0 ? (
          <p className={`m-0 text-sm ${PANEL}`} data-testid="copy-public-no-space">{t("copyPublic.noSpace")}</p>
        ) : (
          <div className="mb-4">
            <label className="mb-1 block text-sm font-medium" htmlFor="copy-public-space">{t("copyPublic.spaceLabel")}</label>
            <Select id="copy-public-space" testId="copy-public-space" value={spaceId} onChange={setPicked}
              options={editable.map((sp) => ({ value: sp.id, label: spaceTitle(sp) }))} />
          </div>
        )}
        <div className="flex gap-2">
          <Button variant="primary" data-testid="copy-public-submit" disabled={!spaceId || editable.length === 0 || copy.isPending}
            onClick={submit}>
            {copy.isPending ? t("copyPublic.copying") : t("copyPublic.submit")}
          </Button>
          <Button variant="ghost" data-testid="copy-public-cancel" onClick={() => navigate("/")}>{t("common.cancel")}</Button>
        </div>
      </div>
    </AppShell>
  );
}
