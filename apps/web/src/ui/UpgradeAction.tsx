import { Link } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { useAdminSurfaces } from "../data/queries";
import { BILLING_PATH, upgradePath } from "./upgrade-path";
import { buttonVariants } from "./Button";

// The next step in an upgrade notice: a link to billing for those who can open it, otherwise "ask an
// administrator" (see upgrade-path.ts). Drawn as a primary button so it reads as an action.
export function UpgradeAction({ testId = "upgrade-action" }: { testId?: string }) {
  const { t } = useTranslation();
  const surfaces = useAdminSurfaces();
  if (upgradePath(surfaces.data) === "billing") {
    return (
      <Link to={BILLING_PATH} className={`${buttonVariants({ variant: "primary", size: "sm" })} self-start no-underline`} data-testid={testId} data-path="billing">
        {t("upgrade.toBilling")}
      </Link>
    );
  }
  return <span data-testid={testId} data-path="ask-admin">{t("upgrade.askAdmin")}</span>;
}
