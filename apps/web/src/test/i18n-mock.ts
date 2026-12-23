// Stand-in for react-i18next whose t() echoes the key. Use it as the whole module:
//   vi.mock("react-i18next", () => import("../test/i18n-mock"));
// `t` is one stable function, as react-i18next's is, so memoised rows do not re-render.
export const initReactI18next = { type: "3rdParty", init: () => {} };
const t = (key: string) => key;
export const useTranslation = () => ({ t, i18n: { language: "en" } });
