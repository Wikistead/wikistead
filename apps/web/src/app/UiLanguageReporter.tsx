import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useAccountSettings, useUpdateAccountSettings } from "../data/queries";
import type { Lang } from "../i18n";

/**
 * Tells the server which language the app is shown in, so mail to a member who chose none (in a
 * workspace that set none) is not sent in English. Stored apart from the member's own choice.
 *
 * Sent once per language per page load: a failed report is retried on the next load, and two tabs in
 * two languages cannot keep overwriting each other.
 */
export function UiLanguageReporter() {
  const { i18n } = useTranslation();
  const settings = useAccountSettings();
  const { mutate } = useUpdateAccountSettings();
  const reported = useRef<string | null>(null);
  const known = settings.data?.uiLanguage; // undefined until the settings are read, and with a server that has no such field
  const shown = i18n.language as Lang;
  useEffect(() => {
    if (known === undefined || known === shown || reported.current === shown) return;
    reported.current = shown;
    mutate({ uiLanguage: shown }, { onError: () => {} });
  }, [known, shown, mutate]);
  return null;
}
