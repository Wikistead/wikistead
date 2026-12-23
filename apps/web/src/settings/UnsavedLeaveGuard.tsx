import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "../ui/dialogs";
import { useUnsavedChangesGuard } from "../ui/SettingsSaveBar";
import { useBeforeUnloadGuard } from "../editor/unsyncedSignal";

// Leave-with-unsaved-input prompts for "add" rows that have a Create button instead of a save bar.
export function UnsavedLeaveGuard({ when, testId }: {
  /** True while the row holds input that has not been submitted. */
  when: boolean;
  /** Prefix for the dialog's confirm button (`${testId}-leave-confirm`). */
  testId: string;
}) {
  const { t } = useTranslation();
  const guard = useUnsavedChangesGuard(when);
  useBeforeUnloadGuard(when);
  return (
    <ConfirmDialog
      open={guard.blocked}
      title={t("settingsForm.leaveTitle")}
      message={t("settingsForm.leaveMessage")}
      confirmLabel={t("settingsForm.leaveConfirm")}
      confirmTestId={`${testId}-leave-confirm`}
      onClose={guard.stay}
      onConfirm={guard.proceed}
    />
  );
}
