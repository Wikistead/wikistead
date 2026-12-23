import { useTranslation } from "react-i18next";
import { ExternalLink } from "lucide-react";
import { CopyButton } from "../ui/CopyButton";
import type { GuideStep, Preset } from "./sign-in-presets";

// Numbered IdP setup steps with copy buttons for our values. Shared by the OIDC form and the SAML section.

/** Our values that steps can show for copying. */
export interface GuideValues {
  redirectUri?: string
  acsUrl?: string
  spEntityId?: string
  autheliaYaml?: string
}

/** Copy key per step kind, so a new kind without an entry fails to compile. */
const STEP_KEY: Record<Exclude<GuideStep["kind"], "note">, string> = {
  open: "signInPresets.stepOpen",
  choose: "signInPresets.stepChoose",
  pasteRedirect: "signInPresets.stepPaste",
  pasteAcs: "signInPresets.stepPaste",
  pasteEntity: "signInPresets.stepPaste",
  copyClient: "signInPresets.stepCopyClient",
  set: "signInPresets.stepSet",
  autheliaYaml: "signInPresets.stepAutheliaYaml",
};

function CopyValue({ value, testId, label }: { value: string; testId: string; label: string }) {
  return (
    <div className="mt-1 flex items-center gap-1">
      <code className="min-w-0 flex-1 break-all rounded-md border border-border px-2 py-1 font-mono text-xs" data-testid={testId}>{value}</code>
      <CopyButton value={value} testId={`${testId}-copy`} label={label} />
    </div>
  );
}

export function PresetSteps({ preset, values, name }: { preset: Preset; values: GuideValues; name: string }) {
  const { t } = useTranslation();
  return (
    <div className="flex flex-col gap-1" data-testid={`preset-guide-${preset.id}`}>
      <ol className="m-0 flex list-decimal flex-col gap-1.5 pl-5 text-xs">
        {preset.steps.map((s, i) => {
          const pasted = s.kind === "pasteRedirect" ? values.redirectUri : s.kind === "pasteAcs" ? values.acsUrl
            : s.kind === "pasteEntity" ? values.spEntityId : s.kind === "autheliaYaml" ? values.autheliaYaml : undefined;
          const sentence = s.kind === "note" ? t(s.key) : t(STEP_KEY[s.kind], {
            path: "path" in s ? s.path : "",
            field: "field" in s ? s.field : "",
            value: "value" in s ? s.value : "",
            where: "where" in s ? s.where : "",
          });
          return (
            <li key={i} data-testid={`preset-step-${s.kind}`}>
              <span>{sentence}</span>
              {pasted !== undefined && (s.kind === "autheliaYaml" ? (
                <div className="mt-1 flex items-start gap-1">
                  <pre className="m-0 min-w-0 flex-1 overflow-x-auto rounded-md border border-border px-2 py-1 font-mono text-xs" data-testid="preset-authelia-yaml">{pasted}</pre>
                  <CopyButton value={pasted} testId="preset-authelia-yaml-copy" label={t("signInPresets.copyYaml")} />
                </div>
              ) : (
                <CopyValue value={pasted} testId={`preset-value-${s.kind}`} label={t("signInPresets.copyFor", { field: "field" in s ? s.field : "" })} />
              ))}
            </li>
          );
        })}
      </ol>
      <a href={preset.docs} target="_blank" rel="noreferrer" className="flex w-fit items-center gap-1 text-xs underline underline-offset-2"
        data-testid="preset-docs">
        {t("signInPresets.docsLink", { name })}
        <ExternalLink size={12} aria-hidden />
      </a>
    </div>
  );
}
