import { useEffect } from "react";
import { useTheme } from "./ThemeProvider";
import { useBranding } from "../data/queries";
import { applyAccent, resolvedScheme } from "./branding";
import { applyTenantTheme, useThemePreview } from "./theme";

// Applies the accent colour to :root, mounted once at the app root. The user's own accent (this device)
// wins over the tenant accent (public, also for guests). Follows the theme, including OS changes.
export function BrandingApplier() {
  const { theme, accent: userAccent } = useTheme();
  const branding = useBranding().data;
  const tenantAccent = branding?.accentKey ?? null;
  const effective = userAccent ?? tenantAccent; // user, then tenant
  // The workspace theme: the admin's unsaved preview, else the stored one (null if the plan lacks it).
  const preview = useThemePreview();
  const storedTheme = branding?.theme ?? null;
  const tenantTheme = preview ?? storedTheme;

  useEffect(() => {
    const apply = () => {
      applyAccent(effective, theme);
      applyTenantTheme(tenantTheme, resolvedScheme(theme));
    };
    apply();
    // Under "system", follow OS light/dark changes.
    if (theme !== "system" || typeof window === "undefined") return;
    const mql = window.matchMedia("(prefers-color-scheme: dark)");
    mql.addEventListener("change", apply);
    return () => mql.removeEventListener("change", apply);
  }, [effective, theme, tenantTheme]);

  return null;
}
