import { useMail } from "../data/mail-delivery";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Navigate, Outlet, Route, Routes } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { LoadFailed } from "../ui/LoadFailed";
import { IdCard, SquarePen, Palette, HardDriveDownload, Loader2, Bell, KeyRound, ShieldCheck, Zap, Code, MonitorSmartphone, Upload, Trash2 } from "lucide-react";
import { AppShell } from "../app/AppShell";
import { LoginScreen } from "../app/LoginScreen";
import { useSession } from "../session/SessionProvider";
import { useTheme, type Theme } from "../app/ThemeProvider";
import { useVimMono } from "../app/FontProvider";
import { useTocPref } from "../toc/useTocPref";
import { AccentPicker } from "./AccentPicker";
import { Avatar } from "../ui/Avatar";
import { Button } from "../ui/Button";
import { shortPrincipalId } from "../ui/principal-label";
import { Input } from "../ui/Input";
import { RadioGroup } from "../ui/RadioGroup";
import { MailLanguageSelect } from "./MailLanguageSelect";
import { SwitchRow } from "../ui/Switch";
import { notify } from "../ui/toast";
import { useAccountSettings, useUpdateAccountSettings, useUploadAvatar, useRemoveAvatar, useMyApiKeys, useMyApiKeyPolicy, useMyActivity, useEntitlements } from "../data/queries";
import { UpgradeNotice } from "../ui/UpgradeNotice";
import { issuanceGate } from "../ui/issuance-gate";
import { upgradePath } from "../ui/upgrade-path";
import { useProductName } from "../app/product-name";
import { ActivityHeatmap } from "./ActivityHeatmap";
import { ApiKeysPanel } from "./ApiKeysPanel";
import { SecondFactorPanel } from "./SecondFactorPanel";
import { RecoveryCodesPanel } from "./RecoveryCodesPanel";
import { DataExportPanel } from "./DataExportPanel";
import { ResetFactorsPanel } from "./ResetFactorsPanel";
import { ConnectionsLinkPanel } from "./ConnectionsLinkPanel";
import { LeaveWorkspaceSection } from "./LeaveWorkspaceSection";
import { DeleteAccountSection } from "./DeleteAccountSection";
import { PasswordChangePanel } from "./PasswordChangePanel";
import { SessionsPanel } from "./SessionsPanel";
import { ConnectedAppsPanel } from "./ConnectedAppsPanel";
import { downloadTenantExport } from "../data/exportApi";
import { COMMANDS, resolveKey, chordFromEvent, displayChord, validateAssignment, type Keybindings, type CommandDef } from "../app/keybindings";
import { SettingsShell, SettingsPane, type SettingsTab } from "./SettingsShell";
import { useMyFactors } from "../data/queries";
import { useAdminSurfaces } from "../data/queries";
import { FullPageLoader } from "../ui/FullPageLoader";
import { notifyProblem, problemToast } from "../data/problem-message";
import { prepareAvatar } from "./avatar-file";

// Personal account settings. The server scopes every read and write to the authenticated member
// (WHERE sub = req.user.sub). No FGA check is involved.

function useAccountTabs(): SettingsTab[] {
  const { t } = useTranslation();
  // Profile stays first because it is the index route.
  return [
    { key: "profile", label: t("accountNav.profile"), to: "/settings/account", end: true, icon: IdCard },
    { key: "security", label: t("accountNav.security"), to: "/settings/account/security", icon: ShieldCheck },
    // These only narrow what is sent. Display authz stays server-side.
    { key: "notifications", label: t("accountNav.notifications"), to: "/settings/account/notifications", icon: Bell },
    { key: "theme", label: t("accountNav.theme"), to: "/settings/account/theme", icon: Palette },
    { key: "editor", label: t("accountNav.editor"), to: "/settings/account/editor", icon: SquarePen },
    // If the tenant restricts issuing to admins, this tab lists existing keys without a form.
    { key: "api-keys", label: t("accountNav.apiKeys"), to: "/settings/account/api-keys", icon: KeyRound },
    // The export is filtered to what the member can view, so it lives in personal settings instead of /admin.
    { key: "data", label: t("accountNav.data"), to: "/settings/account/data", icon: HardDriveDownload },
  ];
}

// Settings page shell: heading, description, a single column.
function SettingsPage({ title, description, children }: { title: string; description?: string; children: ReactNode }) {
  return (
    <SettingsPane width="page" title={title} description={description}>
      <div className="flex flex-col gap-4">{children}</div>
    </SettingsPane>
  );
}
function SettingsCard({ children, testid }: { children: ReactNode; testid?: string }) {
  return (
    <section className="mb-2" data-testid={testid}>{children}</section>
  );
}

const fileToBase64 = (file: Blob): Promise<string> =>
  new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => { const s = String(r.result); resolve(s.slice(s.indexOf(",") + 1)); };
    r.onerror = reject;
    r.readAsDataURL(file);
  });

// Exported for tests.
export function ProfileTab() {
  const { t } = useTranslation();
  const { sub, displayName, picture, refresh } = useSession();
  const settings = useAccountSettings();
  const update = useUpdateAccountSettings();
  const uploadAvatar = useUploadAvatar();
  const removeAvatar = useRemoveAvatar();
  const fileRef = useRef<HTMLInputElement>(null);
  const [name, setName] = useState("");
  // Keyed on the stored value. If it changes (another tab, server normalization) while `name` has
  // drifted from the last synced value, skip the sync so typing is not overwritten.
  const confirmed = useRef<string | null>(null);
  useEffect(() => {
    const incoming = settings.data?.displayNameOverride ?? "";
    if (confirmed.current === null || name === confirmed.current) setName(incoming);
    confirmed.current = incoming;
  }, [settings.data?.displayNameOverride]);

  // Without settings the fields show defaults, and saving those would overwrite the real values.
  if (settings.isError) {
    return (
      <div data-testid="account-profile">
        <SettingsPage title={t("accountNav.profile")} description={t("account.profileHint")}>
          <LoadFailed testId="account-profile-failed" variant="page" onRetry={() => { void settings.refetch(); }} />
        </SettingsPage>
      </div>
    );
  }

  const saveName = () =>
    update.mutate({ displayNameOverride: name }, {
      onSuccess: () => { void refresh(); notify.success(t("toast.saved")); },
      onError: problemToast(t),
    });
  const resetName = () =>
    update.mutate({ displayNameOverride: null }, {
      onSuccess: () => { setName(""); void refresh(); notify.success(t("toast.saved")); },
      onError: problemToast(t),
    });
  const onPick = async (file: File | undefined) => {
    if (!file) return;
    try {
      // Check and scale down before upload, so the user gets a specific message.
      await uploadAvatar.mutateAsync(await fileToBase64(await prepareAvatar(file)));
      void refresh();
      notify.success(t("toast.saved"));
    } catch (e) { notifyProblem(e, t); }
  };

  return (
    <div data-testid="account-profile">
    <SettingsPage title={t("accountNav.profile")} description={t("account.profileHint")}>
      <SettingsCard>
        <label className="mb-1 block text-sm font-medium">{t("account.displayName")}</label>
        {/* The identity provider owns an OIDC user's name (anti-impersonation), so it is read-only and the
            server refuses the write. canOverrideDisplayName matches that server guard. */}
        {settings.data && !settings.data.canOverrideDisplayName ? (
          <>
            <p className="mb-2 text-xs text-fg-dim">{t("account.displayNameIdpManaged")}</p>
            <p className="text-sm font-medium" data-testid="account-name-readonly">{settings.data.oidcDisplayName ?? (sub ? shortPrincipalId(sub) : "")}</p>
          </>
        ) : (
          <>
            <p className="mb-2 text-xs text-fg-dim">{t("account.displayNameHint")}</p>
            <div className="flex items-center gap-2">
              <Input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={settings.data?.oidcDisplayName ?? (sub ? shortPrincipalId(sub) : "")}
                data-testid="account-name-input"
              />
              <Button onClick={saveName} disabled={update.isPending} data-testid="account-name-save">{t("common.save")}</Button>
            </div>
            {settings.data?.displayNameOverride != null && (
              <button type="button" className="mt-2 text-xs text-fg-dim underline hover:text-foreground" onClick={resetName} data-testid="account-name-reset">
                {t("account.resetToIdp", { name: settings.data?.oidcDisplayName ?? (sub ? shortPrincipalId(sub) : "") })}
              </button>
            )}
          </>
        )}
      </SettingsCard>

      <SettingsCard>
        <label className="mb-1 block text-sm font-medium">{t("account.avatar")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.avatarHint")}</p>
        <div className="flex items-center gap-3">
          <Avatar
            /* `name` drives the chip's initials, and the short id matches the id shown above. */
            name={displayName ?? (sub ? shortPrincipalId(sub) : "")}
            src={picture}
            seed={sub ?? "" /* a colour seed, never rendered */}
            size={48}
            data-testid="account-avatar"
          />
          <input
            ref={fileRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            className="hidden"
            data-testid="account-avatar-input"
            onChange={(e) => { void onPick(e.target.files?.[0]); e.target.value = ""; }}
          />
          <Button variant="default" onClick={() => fileRef.current?.click()} disabled={uploadAvatar.isPending} data-testid="account-avatar-upload">
            <Upload size={14} aria-hidden="true" />
            {t("account.uploadAvatar")}
          </Button>
          {settings.data?.hasAvatar && (
            // Danger-styled, no confirm: re-uploading restores it.
            <Button variant="dangerGhost" onClick={() => removeAvatar.mutate(undefined, { onSuccess: () => { void refresh(); }, onError: problemToast(t) })} disabled={removeAvatar.isPending} data-testid="account-avatar-remove">
              <Trash2 size={14} aria-hidden="true" />
              {t("account.removeAvatar")}
            </Button>
          )}
        </div>
      </SettingsCard>

      <SettingsCard testid="account-activity">
        <label className="mb-1 block text-sm font-medium">{t("account.activityTitle")}</label>
        <p className="mb-3 text-xs text-fg-dim">{t("account.activityHint")}</p>
        <ActivitySection />
      </SettingsCard>

      <LeaveWorkspaceSection />
      <DeleteAccountSection />
    </SettingsPage>
    </div>
  );
}

// The caller's contribution heatmap over the last ~12 months. Buckets follow the browser's timezone.
function ActivitySection() {
  const { t } = useTranslation();
  const tz = useMemo(() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } }, []);
  const activity = useMyActivity(tz);
  if (activity.isError) return <p className="text-xs text-fg-dim">{t("account.activityFailed")}</p>;
  if (activity.isLoading || !activity.data) return <div className="h-[98px] w-full animate-pulse rounded bg-panel-2 motion-reduce:animate-none" aria-hidden="true" />;
  return <ActivityHeatmap days={activity.data.days} />;
}

// One remappable shortcut. "Change" captures the next chord by event.code in the capture phase (ahead of
// app and vim handlers) and validates it like the server does.
function ShortcutRow({ cmd, keybindings, onSave, onReset }: { cmd: CommandDef; keybindings: Keybindings; onSave: (id: string, chord: string) => void; onReset: (id: string) => void }) {
  const { t } = useTranslation();
  const [capturing, setCapturing] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const current = resolveKey(cmd.id, keybindings);
  const overridden = keybindings[cmd.id] != null;

  useEffect(() => {
    if (!capturing) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") { setCapturing(false); setErr(null); return; }
      const chord = chordFromEvent(e);
      if (!chord) return; // modifier only: keep waiting for a real key
      const error = validateAssignment(cmd.id, chord, keybindings);
      if (error) { setErr(error); return; }
      setCapturing(false);
      setErr(null);
      onSave(cmd.id, chord);
    };
    window.addEventListener("keydown", onKey, true); // capture phase: beat app/vim handlers
    return () => window.removeEventListener("keydown", onKey, true);
  }, [capturing, cmd.id, keybindings, onSave]);

  return (
    <div className="flex items-center justify-between gap-2 rounded-md border border-border px-3 py-2" data-testid={`kb-row-${cmd.id}`}>
      <span className="text-sm">{t(cmd.labelKey)}</span>
      <div className="flex items-center gap-2">
        {capturing ? (
          <span className={`text-xs ${err ? "text-[var(--danger)]" : "text-fg-dim"}`} data-testid="kb-capturing">{err ? t(err) : t("account.kbPress")}</span>
        ) : (
          <kbd className="rounded border border-border bg-panel-2 px-1.5 py-0.5 text-xs" data-testid={`kb-current-${cmd.id}`}>{displayChord(current)}</kbd>
        )}
        <Button size="sm" onClick={() => { setErr(null); setCapturing((c) => !c); }} data-testid={`kb-change-${cmd.id}`}>{capturing ? t("common.cancel") : t("account.kbChange")}</Button>
        {overridden && !capturing && <Button size="sm" variant="ghost" onClick={() => onReset(cmd.id)} data-testid={`kb-reset-${cmd.id}`}>{t("account.kbReset")}</Button>}
      </div>
    </div>
  );
}

function EditorTab() {
  const { t } = useTranslation();
  const settings = useAccountSettings();
  const update = useUpdateAccountSettings();
  // Otherwise a failed save would look saved.
  const failed = { onError: problemToast(t) };
  const mode = settings.data?.editorKeymap ?? "local";
  const dmode = settings.data?.editorDisplayMode ?? "local"; // startup display mode
  const kb = settings.data?.keybindings ?? {};
  const { vimMono, setVimMono } = useVimMono(); // does vim bring its column grid (device-local)
  const { on: tocOn, setOn: setTocOn, depth: tocDepth, setDepth: setTocDepth } = useTocPref(); // TOC on/off + depth
  // Startup keymap (server-side). 'local' follows this device's last toolbar toggle.
  const choose = (m: "local" | "vim" | "default") => update.mutate({ editorKeymap: m }, failed);
  const saveKb = (id: string, chord: string) => update.mutate({ keybindings: { ...kb, [id]: chord } }, failed);
  const resetKb = (id: string) => { const next = { ...kb }; delete next[id]; update.mutate({ keybindings: next }, failed); };
  // Only the vim button is configurable. The unused mode half is written back unchanged for the server's
  // strict shape.
  const chrome = settings.data?.editorChrome ?? null;
  const modesVisible = chrome?.modesVisible ?? { live: true, source: true, reading: true, wysiwyg: true };
  const vimToggleVisible = chrome?.vimToggleVisible ?? true;
  const writeVimToggleVisible = (v: boolean) => update.mutate({ editorChrome: { vimToggleVisible: v, modesVisible } }, failed);
  // Hide Markdown marks while writing in Live (formerly the WYSIWYG mode).
  const hideMarks = settings.data?.editorHideMarks ?? false;
  // Without settings the values are defaults, and writing from those would discard real preferences.
  if (settings.isError) {
    return (
      <div data-testid="account-editor">
        <SettingsPage title={t("accountNav.editor")} description={t("account.editorHint")}>
          <LoadFailed testId="account-editor-failed" variant="page" onRetry={() => { void settings.refetch(); }} />
        </SettingsPage>
      </div>
    );
  }
  return (
    <div data-testid="account-editor">
    <SettingsPage title={t("accountNav.editor")} description={t("account.editorHint")}>
      <SettingsCard>
      <label className="mb-1 block text-sm font-medium">{t("account.keymap")}</label>
      <p className="mb-2 text-xs text-fg-dim">{t("account.keymapHint")}</p>
      <RadioGroup
        value={mode}
        onChange={(v) => choose(v as "local" | "vim" | "default")}
        ariaLabel={t("account.keymap")}
        testId="account-keymap"
        options={(["local", "vim", "default"] as const).map((m) => ({ value: m, label: t(`account.keymap_${m}`) }))}
      />
      </SettingsCard>

      <SettingsCard testid="account-vim-clipboard">
        {/* 'paste': p/P read the system clipboard. Yank and delete never write it. */}
        <label className="mb-1 block text-sm font-medium">{t("account.vimClipboard")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.vimClipboardHint")}</p>
        <RadioGroup
          value={settings.data?.editorVimClipboard ?? "off"}
          onChange={(v) => update.mutate({ editorVimClipboard: v as "off" | "paste" }, failed)}
          ariaLabel={t("account.vimClipboard")}
          testId="account-vim-clipboard"
          options={(["off", "paste"] as const).map((m) => ({ value: m, label: t(`account.vimClipboard_${m}`) }))}
        />
      </SettingsCard>

      <SettingsCard testid="account-atom-policy">
        {/* The atom/typed-body policy line. This is the only place it is shown. */}
        <label className="mb-1 block text-sm font-medium">{t("account.selectionModel")}</label>
        <p className="text-xs text-fg-dim">{t("account.selectionModelHint")}</p>
      </SettingsCard>

      <SettingsCard>
        {/* Startup display mode (Live or Source), independent of the keymap. */}
        <label className="mb-1 block text-sm font-medium">{t("account.displayMode")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.displayModeHint")}</p>
        <RadioGroup
          value={dmode}
          onChange={(v) => update.mutate({ editorDisplayMode: v as "local" | "live" | "source" }, failed)}
          ariaLabel={t("account.displayMode")}
          testId="account-displaymode"
          options={(["local", "live", "source"] as const).map((m) => ({
          value: m,
          label: t(`account.displayMode_${m}`),
          // Same per-mode icons as the editor chrome.
          icon: { local: <MonitorSmartphone />, live: <Zap />, source: <Code /> }[m],
        }))}
        />
      </SettingsCard>

      <SettingsCard testid="account-hide-marks-card">
        {/* Live only, off while vim is on. Display-only: the page stays standard Markdown. */}
        <label className="mb-1 block text-sm font-medium">{t("account.hideMarks")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.hideMarksHint")}</p>
        <SwitchRow
          checked={hideMarks}
          onChange={(v) => update.mutate({ editorHideMarks: v }, failed)}
          testId="account-hide-marks"
          label={t(hideMarks ? "account.hideMarksOn" : "account.hideMarksOff")}
        />
      </SettingsCard>

      <SettingsCard testid="account-chrome">
        {/* Hiding the vim button never disables vim. Ctrl+Alt+V and the keymap setting still work. */}
        <label className="mb-1 block text-sm font-medium">{t("account.chrome")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.chromeHint")}</p>
        <SwitchRow
          checked={vimToggleVisible}
          onChange={writeVimToggleVisible}
          testId="account-chrome-vim"
          label={t(vimToggleVisible ? "account.chromeVimShown" : "account.chromeVimHidden")}
        />
      </SettingsCard>

      <SettingsCard>
        {/* No font picker: the browser substitutes fonts for scripts a face lacks. The only choice is
            whether vim uses a monospace grid. */}
        <label className="mb-1 block text-sm font-medium">{t("account.vimMono")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.vimMonoHint")}</p>
        <SwitchRow
          checked={vimMono}
          onChange={setVimMono}
          testId="account-vim-mono"
          label={t(vimMono ? "account.vimMonoOn" : "account.vimMonoOff")}
        />
      </SettingsCard>

      <SettingsCard>
        {/* Table of contents on/off and depth (device-local). The TOC rail filters by this depth. */}
        <label className="mb-1 block text-sm font-medium">{t("account.toc")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.tocHint")}</p>
        <div className="mb-4">
          <SwitchRow
            checked={tocOn}
            onChange={setTocOn}
            testId="account-toc"
            label={t(tocOn ? "account.toc_on" : "account.toc_off")}
          />
        </div>
        <label className="mb-1 block text-sm font-medium">{t("account.tocDepth")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.tocDepthHint")}</p>
        <RadioGroup
          variant="segmented"
          value={String(tocDepth)}
          onChange={(v) => setTocDepth(Number(v) as 1 | 3 | 6)}
          ariaLabel={t("account.tocDepth")}
          testId="account-tocdepth"
          options={([1, 3, 6] as const).map((d) => ({ value: String(d), label: t(`account.tocDepth_${d}`) }))}
        />
      </SettingsCard>

      <SettingsCard>
        <label className="mb-1 block text-sm font-medium">{t("account.shortcuts")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.shortcutsHint")}</p>
        <div className="flex flex-col gap-2">
          {COMMANDS.map((c) => <ShortcutRow key={c.id} cmd={c} keybindings={kb} onSave={saveKb} onReset={resetKb} />)}
        </div>
      </SettingsCard>
    </SettingsPage>
    </div>
  );
}

// Global switch and the default event mask for watches without one. Mentions have no per-watch mask, so
// they are here too. These only narrow fan-out.
const DEFAULT_MASK_TYPES = [
  "page.published",
  "page.restored",
  "comment.created",
  "attachment.confirmed",
  "page.made_public",
  "page.made_non_public",
  "mention",
] as const;
export function NotificationsTab() {
  const { t } = useTranslation();
  const mail = useMail();
  const product = useProductName(); // the hint names the product
  const settings = useAccountSettings();
  const update = useUpdateAccountSettings();
  const failed = { onError: problemToast(t) }; // a setting that did not save says so
  const enabled = settings.data?.notificationsEnabled ?? true;
  const mask = settings.data?.defaultEventMask ?? [];
  const all = mask.length === 0;
  const toggleType = (type: string) => {
    const current = all ? [...DEFAULT_MASK_TYPES] : mask;
    const next = current.includes(type) ? current.filter((x) => x !== type) : [...current, type];
    update.mutate({ defaultEventMask: next.length === DEFAULT_MASK_TYPES.length ? [] : next }, failed);
  };
  // Without settings these are defaults, and toggling from them would overwrite the saved preference.
  if (settings.isError) {
    return (
      <SettingsPage title={t("account.notifications.title")} description={t("account.notifications.desc")}>
        <LoadFailed testId="account-notifications-failed" variant="page" onRetry={() => { void settings.refetch(); }} />
      </SettingsPage>
    );
  }
  return (
    <SettingsPage title={t("account.notifications.title")} description={t("account.notifications.desc")}>
      <SettingsCard testid="notifications-enabled-card">
        <label className="flex cursor-pointer items-center justify-between gap-3">
          <span className="text-[length:var(--text-ui)] text-foreground">{t("account.notifications.enabled")}</span>
          <input
            type="checkbox"
            role="switch"
            checked={enabled}
            disabled={update.isPending || settings.isLoading}
            onChange={(e) => update.mutate({ notificationsEnabled: e.target.checked }, failed)}
            data-testid="notifications-enabled"
          />
        </label>
        <p className="mb-0 mt-1 text-[length:var(--text-xs)] text-fg-dim">{t("account.notifications.enabledHint")}</p>
      </SettingsCard>
      {/* Auto-watch decides which pages are watched, so the global delivery switch does not cover it. */}
      <SettingsCard testid="auto-watch-card">
        <label className="flex cursor-pointer items-center justify-between gap-3">
          <span className="text-[length:var(--text-ui)] text-foreground">{t("account.notifications.autoWatch")}</span>
          <input
            type="checkbox"
            role="switch"
            checked={settings.data?.autoWatch ?? true}
            disabled={update.isPending || settings.isLoading}
            onChange={(e) => update.mutate({ autoWatch: e.target.checked }, failed)}
            data-testid="auto-watch"
          />
        </label>
        <p className="mb-0 mt-1 text-[length:var(--text-xs)] text-fg-dim">{t("account.notifications.autoWatchHint")}</p>
      </SettingsCard>
      {/* Email delivery, under the global switch above. */}
      <SettingsCard testid="email-prefs-card">
        {mail.pick(null, <p className="mb-2 mt-0 text-[length:var(--text-xs)] text-fg-dim" data-testid="email-prefs-no-mail">{t("account.notifications.noMail")}</p>)}
        <label className="flex cursor-pointer items-center justify-between gap-3">
          <span className="text-[length:var(--text-ui)] text-foreground">{t("account.notifications.emailImmediate")}</span>
          <input
            type="checkbox"
            role="switch"
            checked={settings.data?.emailImmediate ?? true}
            disabled={mail.pick(false, true) || update.isPending || settings.isLoading || !enabled}
            onChange={(e) => update.mutate({ emailImmediate: e.target.checked }, failed)}
            data-testid="email-immediate"
          />
        </label>
        <p className="mb-2 mt-1 text-[length:var(--text-xs)] text-fg-dim">{t("account.notifications.emailImmediateHint")}</p>
        <label className="flex cursor-pointer items-center justify-between gap-3">
          <span className="text-[length:var(--text-ui)] text-foreground">{t("account.notifications.emailDigest")}</span>
          <input
            type="checkbox"
            role="switch"
            checked={settings.data?.emailDigest ?? false}
            disabled={mail.pick(false, true) || update.isPending || settings.isLoading || !enabled}
            onChange={(e) => update.mutate({ emailDigest: e.target.checked }, failed)}
            data-testid="email-digest"
          />
        </label>
        <p className="mb-0 mt-1 text-[length:var(--text-xs)] text-fg-dim">{t("account.notifications.emailDigestHint")}</p>
      </SettingsCard>
      {/* The language of emails, separate from the UI language. */}
      <SettingsCard testid="account-language-card">
        <label className="mb-1 block text-sm font-medium">{t("account.notifications.language")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.notifications.languageHint", { product })}</p>
        <MailLanguageSelect
          value={settings.data?.language ?? null}
          onChange={(language) => update.mutate({ language }, failed)}
          noneLabel={t("account.notifications.language_workspace")}
          labelOf={(l) => t(`account.notifications.language_${l}`)}
          ariaLabel={t("account.notifications.language")}
          testId="account-language"
        />
      </SettingsCard>
      <SettingsCard testid="notifications-mask-card">
        <div className="mb-2 text-[length:var(--text-ui)] text-foreground">{t("account.notifications.defaultMask")}</div>
        <p className="mb-3 text-[length:var(--text-xs)] text-fg-dim">{t("account.notifications.defaultMaskHint")}</p>
        <div className="flex flex-col gap-1.5">
          {DEFAULT_MASK_TYPES.map((type) => (
            <label key={type} className="inline-flex cursor-pointer items-center gap-2 text-[length:var(--text-ui)] text-foreground">
              <input
                type="checkbox"
                checked={all || mask.includes(type)}
                disabled={update.isPending || settings.isLoading || !enabled}
                onChange={() => toggleType(type)}
                data-testid={`default-mask-${type}`}
              />
              {t(`eventTypes.${type}`)}
            </label>
          ))}
        </div>
      </SettingsCard>
    </SettingsPage>
  );
}

function ThemeTab() {
  const { t } = useTranslation();
  const { theme, setTheme, accent, setAccent } = useTheme(); // device-local: light/dark and personal accent
  return (
    <div data-testid="account-theme">
    <SettingsPage title={t("accountNav.theme")} description={t("account.themeHint")}>
      <SettingsCard>
      <label className="mb-1 block text-sm font-medium">{t("account.appearance")}</label>
      <p className="mb-2 text-xs text-fg-dim">{t("account.appearanceHint")}</p>
      <RadioGroup
        variant="segmented"
        value={theme}
        onChange={(v) => setTheme(v as Theme)}
        ariaLabel={t("account.appearance")}
        testId="account-theme"
        options={(["light", "dark", "system"] as const).map((th) => ({ value: th, label: t(`account.theme_${th}`) }))}
      />
      </SettingsCard>

      {/* Personal accent (device-local) overriding the tenant accent. null inherits it. */}
      <SettingsCard>
        <label className="mb-1 block text-sm font-medium">{t("account.accent")}</label>
        <p className="mb-2 text-xs text-fg-dim">{t("account.accentHint")}</p>
        <AccentPicker value={accent} onChange={setAccent} inheritLabel={t("account.accentInherit")} />
      </SettingsCard>
    </SettingsPage>
    </div>
  );
}

// Security tab: password, second factors, recovery codes, linked sign-in methods, and active sessions.
export function SecurityTab() {
  const { t } = useTranslation();
  // Whether the member has a password comes from the factors query (`password.canChange`).
  const factors = useMyFactors();
  const password = factors.data?.password;
  return (
    <SettingsPage title={t("accountNav.security")} description={t("account.securityDesc")}>
      {password?.canChange && <PasswordChangePanel rule={password} />}
      <SecondFactorPanel />
      {/* Recovery codes sit beside the factors they replace. */}
      <RecoveryCodesPanel />
      {/* Reset every factor: the next step after using a code because a device was stolen. */}
      <ResetFactorsPanel />
      <ConnectionsLinkPanel />
      {/* Where the account is signed in: browsers, then apps. */}
      <SessionsPanel />
      <ConnectedAppsPanel />
    </SettingsPage>
  );
}

// A member's own API keys. The issuing policy only shapes the UI; the server enforces it and
// scopes the list to the owner.
function ApiKeysTab() {
  const { t } = useTranslation();
  const policy = useMyApiKeyPolicy();
  const keys = useMyApiKeys();
  // Plan API access is a separate condition. The policy's canIssue is FGA-only.
  const ent = useEntitlements();
  const gate = issuanceGate(ent, "apiAccess");
  const surfaces = useAdminSurfaces();
  const canIssue = (policy.data?.canIssue ?? false) && gate === "open";
  return (
    <SettingsPage title={t("accountApiKeys.title")} description={t("accountApiKeys.body")}>
      <div data-testid="account-api-keys">
        {policy.data && !policy.data.canIssue && (
          <p className="mt-0 text-sm text-fg-dim" data-testid="api-keys-restricted">{t("accountApiKeys.restricted")}</p>
        )}
        {/* Only billing admins see the upgrade hint. */}
        {gate === "locked" && (upgradePath(surfaces.data) === "billing"
          ? <UpgradeNotice kind="entitlement" isAdmin testId="api-keys-upgrade" lever="apiAccess"
              title={t("adminApi.lockedTitle")} body={t("adminApi.lockedBody")} />
          : <p className="mt-0 text-sm text-fg-dim" data-testid="api-keys-not-on-plan">{t("accountApiKeys.notOnPlan")}</p>)}
        {ent.isError && <LoadFailed testId="api-keys-entitlements-failed" onRetry={() => { void ent.refetch(); }} />}
        {/* ApiKeysPanel takes rows as a prop, so the load failure is reported here. */}
        {keys.isError && <LoadFailed testId="account-api-keys-failed" onRetry={() => { void keys.refetch(); }} />}
        {!keys.isError && <ApiKeysPanel
          keys={keys.data ?? []}
          canIssue={canIssue}
          maxScope={policy.data?.maxScope ?? "write"}
          maxAgeDays={policy.data?.maxAgeDays ?? null}
          emptyText={t("accountApiKeys.empty")}
        />}
      </div>
    </SettingsPage>
  );
}

// Export everything this member can view as a Markdown ZIP (spaces as directories, images bundled).
// A 413 (over the size limit) gets its own message.
function DataTab() {
  const { t } = useTranslation();
  const { token } = useSession();
  const [exporting, setExporting] = useState(false);
  const run = () => {
    if (exporting) return;
    setExporting(true);
    void downloadTenantExport(token).then((status) => {
      setExporting(false);
      if (status >= 200 && status < 300) notify.success(t("export.done"));
      else notify.error(t(status === 413 ? "export.tooLarge" : "toast.actionFailed"));
    });
  };
  return (
    <div data-testid="account-data">
      <SettingsPage title={t("accountNav.data")} description={t("account.dataHint")}>
        <SettingsCard testid="tenant-export-card">
          <label className="mb-1 block text-sm font-medium">{t("export.tenantTitle")}</label>
          <p className="mb-2 text-xs text-fg-dim">{t("export.tenantHint")}</p>
          <Button onClick={run} disabled={exporting} data-testid="tenant-export">
            {exporting && <Loader2 size={14} className="animate-spin" />} {t("export.tenantButton")}
          </Button>
        </SettingsCard>
        <DataExportPanel />
      </SettingsPage>
    </div>
  );
}

function AccountLayout() {
  const { t } = useTranslation();
  const { status, logout } = useSession();
  const tabs = useAccountTabs();
  // Same condition as the user menu's admin entry. No link is shown while loading or on failure.
  const surfaces = useAdminSurfaces();
  const canEnterAdmin = !surfaces.isError && (surfaces.data?.length ?? 0) > 0;
  if (status === "loading") return <AppShell><FullPageLoader /></AppShell>;
  if (status === "anon") return <LoginScreen />;
  return (
    <AppShell onLogout={logout}>
      <SettingsShell
        title={t("accountNav.title")}
        tabs={tabs}
        crossLink={canEnterAdmin ? { to: "/admin", label: t("adminNav.title") } : undefined}
      >
        <Outlet />
      </SettingsShell>
    </AppShell>
  );
}

// Nested <Routes> (relative to /settings/account/*) so the module can be lazy-loaded.
export function AccountRoot() {
  return (
    <Routes>
      <Route element={<AccountLayout />}>
        <Route index element={<ProfileTab />} />
        <Route path="editor" element={<EditorTab />} />
        <Route path="theme" element={<ThemeTab />} />
        <Route path="notifications" element={<NotificationsTab />} />
        <Route path="api-keys" element={<ApiKeysTab />} />
        <Route path="security" element={<SecurityTab />} />
        <Route path="data" element={<DataTab />} />
        <Route path="*" element={<Navigate to="/settings/account" replace />} />
      </Route>
    </Routes>
  );
}
