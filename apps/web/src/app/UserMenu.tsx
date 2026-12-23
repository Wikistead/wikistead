import { useNavigate } from "react-router-dom";
import { Shield, LogOut, Settings, FileStack, Activity, Sun, Moon, Monitor, Languages, Sparkles, GitCommitHorizontal } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useSession } from "../session/SessionProvider";
import { useAdminSurfaces } from "../data/queries";
import { useTheme, type Theme } from "./ThemeProvider";
import { LANGS, setLang } from "../i18n";
import { Avatar } from "../ui/Avatar";
import { shortPrincipalId } from "../ui/principal-label";
import { releaseNotesUrl, useProductName } from "./product-name";
import { useAppVersion } from "./app-version";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem, DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent, DropdownMenuSeparator } from "../components/ui/dropdown-menu";

// Header user menu (member chrome only): account settings, templates, admin, What's new, language,
// theme and Sign out. The admin entry appears when the server reports any admin page is open to the
// user, beyond `isAdmin`, so a delegated permission such as `manage_connections` gets a way in.
const THEME_ICON = { light: Sun, dark: Moon, system: Monitor } as const;
const THEME_ORDER: Theme[] = ["light", "dark", "system"];

export function UserMenu({ onLogout }: { onLogout: () => void }) {
  const { t, i18n } = useTranslation();
  const { displayName, picture, sub, user, devMode, isAdmin } = useSession();
  const surfaces = useAdminSurfaces();
  const canEnterAdmin = (surfaces.data?.length ?? 0) > 0;
  // "Wikistead v0.x.y" at the bottom of the menu, plus the commit for admins. From the server.
  const product = useProductName();
  const appVersion = useAppVersion(isAdmin);
  const { theme, setTheme } = useTheme();
  const navigate = useNavigate();
  // Never show the raw sub. Without a display name yet, show the short id (not "unknown member").
  const name = displayName ?? (sub ? shortPrincipalId(sub) : t("userMenu.label"));
  // Members set language and theme here at every width, while guest shells show header toggles.
  const CurrentThemeIcon = THEME_ICON[theme];
  const currentLang = (i18n.resolvedLanguage ?? i18n.language) as (typeof LANGS)[number];
  return (
    <>
    {/* DEV badge while the dev-token identity is active, so it is not mistaken for a real session. */}
    {devMode && (
      <span className="ml-2 rounded border border-border bg-panel-2 px-1.5 py-0.5 text-[length:var(--text-xs)] font-semibold tracking-wide text-fg-dim" data-tip={t("userMenu.devModeTitle")} data-testid="dev-mode-badge">
        DEV
      </span>
    )}
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger className="ml-2 flex cursor-pointer rounded-full p-0 leading-none transition-shadow hover:shadow-[0_0_0_2px_var(--panel-2)] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring" aria-label={t("userMenu.label")} data-tip={name} data-testid="user-menu">
        <Avatar name={name} src={picture} seed={user.seed ?? sub ?? name /* a colour seed, never rendered. Shortening it would make two people share a colour */} size={26} data-testid="user-avatar" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" data-testid="user-menu-content">
        <DropdownMenuItem onSelect={() => navigate("/settings/account")} data-testid="user-menu-account">
          <Settings size={14} /> {t("userMenu.accountSettings")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => navigate("/templates")} data-testid="user-menu-templates">
          <FileStack size={14} /> {t("templates.title")}
        </DropdownMenuItem>
        {/* Recent changes across spaces. */}
        <DropdownMenuItem onSelect={() => navigate("/changes")} data-testid="user-menu-recent-changes">
          <Activity size={14} /> {t("recentChanges.title")}
        </DropdownMenuItem>
        {canEnterAdmin && (
          <DropdownMenuItem onSelect={() => navigate("/admin")} data-testid="user-menu-admin">
            <Shield size={14} /> {t("userMenu.tenantAdmin")}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        {/* Release notes on the docs site, in a new tab. */}
        <DropdownMenuItem asChild data-testid="user-menu-whats-new">
          <a href={releaseNotesUrl(i18n.resolvedLanguage ?? i18n.language)} target="_blank" rel="noreferrer">
            <Sparkles size={14} /> {t("userMenu.whatsNew")}
          </a>
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {/* Preferences as submenus listing every option. The trigger shows the current value. */}
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="user-menu-language">
            <Languages size={14} /> <span className="flex-1">{t("language.label")}</span>
            <span className="text-fg-dim">{t(`language.${currentLang}`)}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent data-testid="user-menu-language-menu">
            {LANGS.map((l) => (
              <DropdownMenuItem key={l} onSelect={() => setLang(l)} data-active={currentLang === l ? "" : undefined} data-testid={`user-menu-language-${l}`} className={currentLang === l ? "font-semibold" : undefined}>
                {t(`language.${l}`)}
              </DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger data-testid="user-menu-theme">
            <CurrentThemeIcon size={14} /> <span className="flex-1">{t("theme.label")}</span>
            <span className="text-fg-dim">{t(`theme.${theme}`)}</span>
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent data-testid="user-menu-theme-menu">
            {THEME_ORDER.map((value) => {
              const OptIcon = THEME_ICON[value];
              return (
                <DropdownMenuItem key={value} onSelect={() => setTheme(value)} data-active={theme === value ? "" : undefined} data-testid={`user-menu-theme-${value}`} className={theme === value ? "font-semibold" : undefined}>
                  <OptIcon size={14} /> {t(`theme.${value}`)}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => onLogout()} data-testid="user-menu-logout">
          <LogOut size={14} /> {t("nav.signOut")}
        </DropdownMenuItem>
        {appVersion.data?.version && (
          <div className="px-2 pb-1 pt-1.5 text-[length:var(--text-xs)] text-fg-dim" data-testid="user-menu-version">
            {t("userMenu.version", { product, version: appVersion.data.version })}
            {appVersion.data.commit && <span data-testid="user-menu-commit"> · <span aria-hidden="true" className="inline-flex items-center gap-0.5 align-middle"><GitCommitHorizontal size={12} />{appVersion.data.commit}</span><span className="sr-only">{t("userMenu.commit", { commit: appVersion.data.commit })}</span></span>}
          </div>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
    </>
  );
}
