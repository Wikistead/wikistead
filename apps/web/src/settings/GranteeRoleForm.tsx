// Shared add-flow for granting a role: grantee type, grantee, role. It is stateless and the caller decides what
// "add" does, so it serves both space grants and tenant role assignments.
import { useTranslation } from "react-i18next";
import { Button } from "../ui/Button";
import { FormRow } from "../ui/FormRow";
import { Select } from "../ui/Select";
import { MemberSearchInput, type MemberCandidate } from "../ui/MemberSearchInput";
import { GroupPicker } from "./GroupPicker";
import { ACTION_ICONS } from "../components/ui/action-icons";

export interface GranteeRoleFormProps {
  /** Which grantee types this surface offers. A single entry hides the type control entirely. */
  types: readonly ("user" | "group")[];
  type: "user" | "group";
  onTypeChange: (t: "user" | "group") => void;
  /** User grantee */
  query: string;
  onQueryChange: (q: string) => void;
  picked: { grantee: string; label: string } | null;
  onPick: (c: MemberCandidate | null) => void;
  candidates: readonly MemberCandidate[];
  /** Group grantee */
  groupName: string;
  onGroupNameChange: (n: string) => void;
  knownGroups: readonly string[];
  /** Built-in and custom roles, as one list */
  roleOptions: readonly { value: string; label: string }[];
  role: string;
  onRoleChange: (v: string) => void;
  onAdd: () => void;
  pending?: boolean;
  /** `${testId}-type|-input|-group|-role|-add` */
  testId: string;
  /** Overrides the role Select's testid (the space screen uses `space-grant-capability`). */
  roleTestId?: string;
}

export function GranteeRoleForm(p: GranteeRoleFormProps) {
  const { t } = useTranslation();
  const ready = p.type === "group" ? p.groupName.trim() !== "" : p.picked !== null;
  const searchCopy = p.types.length > 1 ? "common.memberSearch" : "common.granteeSearch";
  return (
    <div className="mb-6">
      <FormRow>
      {p.types.length > 1 && (
        <Select
          value={p.type}
          onChange={(v) => p.onTypeChange(v as "user" | "group")}
          ariaLabel={t("spaceMembers.granteeType")}
          testId={`${p.testId}-type`}
          options={p.types.map((v) => ({ value: v, label: v === "user" ? t("spaceMembers.typeUser") : t("spaceMembers.typeGroup") }))}
        />
      )}
      {p.type === "group" ? (
        <GroupPicker
          value={p.groupName}
          onChange={p.onGroupNameChange}
          known={p.knownGroups}
          testId={`${p.testId}-group`}
          ariaLabel={t("spaceMembers.typeGroup")}
        />
      ) : (
        <MemberSearchInput
          query={p.query}
          onQueryChange={p.onQueryChange}
          picked={p.picked}
          onPick={p.onPick}
          candidates={[...p.candidates]}
          // With a type control beside it the field takes members only. Without one it takes both,
          // and the placeholder says so.
          placeholder={t(searchCopy)}
          ariaLabel={t(searchCopy)}
          inputTestId={`${p.testId}-input`}
          listTestId={`${p.testId}-candidates`}
          itemTestId={`${p.testId}-candidate`}
          unknownMemberLabel={t("spaceMembers.unknownMember")}
        />
      )}
      {/* Built-in and custom roles in one list. The caller encodes the kind in the value. */}
      <Select
        value={p.role}
        onChange={p.onRoleChange}
        ariaLabel={t("spaceMembers.capability")}
        testId={p.roleTestId ?? `${p.testId}-role`}
        options={[...p.roleOptions]}
      />
      <Button variant="primary" disabled={!ready || p.pending} onClick={p.onAdd} data-testid={`${p.testId}-add`}>
        <ACTION_ICONS.add size={14} aria-hidden /> {t("spaceMembers.add")}
      </Button>
      </FormRow>
      {/* Reserved space for the group picker's absolute "unconfirmed" note, so it shifts nothing. */}
      <span aria-hidden className="pointer-events-none block h-8" />
    </div>
  );
}
