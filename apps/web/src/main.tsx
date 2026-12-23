import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { ErrorBoundary } from "./app/ErrorBoundary";
import { TooltipProvider } from "./components/ui/tooltip";
import { installTooltipHost } from "./ui/tooltip-host";
import { i18nReady } from "./i18n";
import { apiFetch } from "./data/apiClient";
import { startEarlyMe } from "./session/early-me";
// UI fonts (OFL, self-hosted). The two Wikistead faces are renamed IBM Plex Sans JP and Plex Mono
// (OFL reserves the "Plex" name for unmodified versions). Inter and Noto Sans JP fill glyph gaps.
// Vendored with overlap flags patched (scripts/patch-font-overlap-flags.py): without them macOS
// renders multi-contour glyphs with reversed fill.
import "./assets/fonts/wikistead-sans-jp/wikistead-sans-jp.css";
import "./assets/fonts/wikistead-code/wikistead-code.css";
import "./assets/fonts/inter/inter.css";
import "./assets/fonts/noto-sans-jp/noto-sans-jp.css";
// Noto Sans SC/KR are loaded per locale by i18n/cjk-fonts.ts: their @font-face rules alone would add
// about 226KB gzip to the entry CSS.
// Editor monospace: Sarasa Fixed J (full width = 2 × half width, so vim columns line up). zh-Hans and
// ko load their regional variant (see i18n/vim-mono-fonts.ts).
import "./assets/fonts/sarasa-fixed-j.css";
import "./styles/tokens.css";
import "./styles/print.css";
import "./styles/ds-controls.css";
import "./styles/macro-modal.css";
import "./styles/figure-viewer.css";
import "./styles/callout-icons.css";
import "./styles/prose.css";
import "./styles/public.css";
import "katex/dist/katex.min.css";

// StrictMode double-invokes effects in dev, which exercises the editor's connect/destroy/reconnect
// path. The DOM tooltip host is installed before the first render so widgets built during mount work.
installTooltipHost();

// Start the session probe in parallel with the locale catalog. SessionProvider adopts the request.
startEarlyMe(() => apiFetch("/auth/me", ""));

// Render once the startup locale's catalog is loaded so the first frame is translated.
void i18nReady.then(() => createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {/* Outermost boundary: without it a render-time throw (such as a lazy chunk 404 after a deploy)
        leaves a blank page. */}
    <ErrorBoundary>
      {/* TooltipProvider carries the shared delay (TOOLTIP_DELAY_MS) for every React <Tooltip>. */}
      <TooltipProvider>
        <App />
      </TooltipProvider>
    </ErrorBoundary>
  </StrictMode>,
));
