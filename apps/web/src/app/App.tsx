import { QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter } from "react-router-dom";
import { SessionProvider } from "../session/SessionProvider";
import { queryClient } from "../data/queryClient";
import { ActiveSpaceProvider } from "./ActiveSpace";
import { ThemeProvider } from "./ThemeProvider";
import { FontProvider } from "./FontProvider";
import { Toasts } from "../ui/toast";
import { LiveAnnouncer } from "../ui/announcer";
import { BrandingApplier } from "./BrandingApplier";
import { ExtensionsApplier } from "./ExtensionsApplier";
import { UiLanguageReporter } from "./UiLanguageReporter";
import { AppRoutes } from "./routes";

export function App() {
  return (
    <ThemeProvider>
      <FontProvider>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <SessionProvider>
            <ActiveSpaceProvider>
              <BrandingApplier />
              <ExtensionsApplier />
              <UiLanguageReporter />
              <AppRoutes />
              <Toasts />
              <LiveAnnouncer />
            </ActiveSpaceProvider>
          </SessionProvider>
        </BrowserRouter>
      </QueryClientProvider>
      </FontProvider>
    </ThemeProvider>
  );
}
