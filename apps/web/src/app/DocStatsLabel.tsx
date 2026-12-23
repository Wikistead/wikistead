import { useTranslation } from "react-i18next";
import { countKindFor, type DocStats } from "../editor/doc-stats";

// Word count and reading time on the meta line. Counts characters for a Japanese or Chinese UI and words
// otherwise (doc-stats.ts). Updates live while editing and shows nothing for an empty page.
export function DocStatsLabel({ stats }: { stats: DocStats }) {
  const { t, i18n } = useTranslation();
  if (stats.minutes === 0) return null;
  const nf = new Intl.NumberFormat(i18n.language);
  const count = countKindFor(i18n.language) === "chars"
    ? t("pageMeta.chars", { count: stats.chars, n: nf.format(stats.chars) })
    : t("pageMeta.words", { count: stats.words, n: nf.format(stats.words) });
  return (
    <span className="mt-1 text-[0.72rem] text-fg-dim" data-testid="page-doc-stats" data-tip={t("pageMeta.readingTimeHint")}>
      {/* Two nowrap halves, so a line break falls between count and reading time. */}
      <span className="whitespace-nowrap">{count}</span>{" "}
      <span className="whitespace-nowrap">· {t("pageMeta.readingTime", { count: stats.minutes, n: nf.format(stats.minutes) })}</span>
    </span>
  );
}
