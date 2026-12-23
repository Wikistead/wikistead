// A relative timestamp plus the absolute time for the hover title.
// ICU's Japanese patterns put a space between the number and the unit, which Japanese typesetting
// does not. Drop a space between a digit and kana/kanji. ko and Latin locales keep theirs.
const DIGIT_SPACE_CJK = /(\d)[   ](?=[぀-ヿ㐀-鿿])/g;
const tidy = (rel: string) => rel.replace(DIGIT_SPACE_CJK, "$1");

export function relTime(iso: string, lang: string): { rel: string; abs: string } {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return { rel: iso, abs: iso };
  const abs = d.toLocaleString();
  const secs = Math.round((d.getTime() - Date.now()) / 1000); // negative = past
  const rtf = new Intl.RelativeTimeFormat(lang, { numeric: "auto" });
  const table: [Intl.RelativeTimeFormatUnit, number][] = [
    ["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60],
  ];
  for (const [unit, s] of table) {
    if (Math.abs(secs) >= s) return { rel: tidy(rtf.format(Math.round(secs / s), unit)), abs };
  }
  return { rel: tidy(rtf.format(secs, "second")), abs };
}
