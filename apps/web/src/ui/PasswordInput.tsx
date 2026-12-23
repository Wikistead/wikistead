import { useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { Eye, EyeOff } from "lucide-react";
import { Input } from "./Input";

// A password field with a show/hide toggle. The toggle is a real button inside the field, with a
// constant name ("show password") and `aria-pressed` for state. It never submits the form.
export function PasswordInput({ className, disabled, toggleTestId, ...props }: Omit<ComponentProps<typeof Input>, "type"> & { toggleTestId?: string }) {
  const { t } = useTranslation();
  const [shown, setShown] = useState(false);
  return (
    <div className="relative">
      <Input {...props} disabled={disabled} type={shown ? "text" : "password"} className={`pr-10 ${className ?? ""}`} />
      <button
        type="button"
        className="absolute inset-y-0 right-0 flex w-9 items-center justify-center rounded-r-md text-fg-dim hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring disabled:opacity-50"
        aria-label={t("auth.showPassword")}
        aria-pressed={shown}
        disabled={disabled}
        data-testid={toggleTestId}
        onClick={() => setShown((s) => !s)}
      >
        {shown ? <EyeOff size={16} aria-hidden="true" /> : <Eye size={16} aria-hidden="true" />}
      </button>
    </div>
  );
}
