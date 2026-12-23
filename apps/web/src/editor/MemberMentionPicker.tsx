import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "../components/ui/dialog";
import { Command, CommandInput, CommandList, CommandItem, CommandEmpty } from "../components/ui/command";
import { fetchMentionable, type Mentionable } from "../data/commentsApi";
import { useDebouncedValue } from "../search/useDebouncedValue";
import type { Bearer } from "../data/apiClient";

// `@` mention picker. The server returns only members who can view the page.
export function MemberMentionPicker({ open, token, pageId, onPick }: {
  open: boolean; token: Bearer; pageId: string;
  onPick: (member: { memberId: string; displayName: string } | null) => void;
}) {
  const { t } = useTranslation();
  const [input, setInput] = useState("");
  const q = useDebouncedValue(input, 150);
  const [members, setMembers] = useState<Mentionable[]>([]);
  useEffect(() => {
    if (!open) return;
    let live = true;
    void fetchMentionable(token, pageId, q).then((m) => { if (live) setMembers(m); });
    return () => { live = false; };
  }, [open, token, pageId, q]);
  const close = (m: Mentionable | null) => {
    setInput("");
    onPick(m ? { memberId: m.memberId, displayName: m.displayName ?? "" } : null);
  };
  return (
    <Dialog open={open} onOpenChange={(o) => { if (!o) close(null); }}>
      <DialogContent className="sm:max-w-md overflow-hidden p-0" showCloseButton={false}>
        <DialogHeader className="sr-only"><DialogTitle>{t("bodyMention.pickerTitle")}</DialogTitle></DialogHeader>
        <Command shouldFilter={false} className="bg-transparent">
          <CommandInput value={input} onValueChange={setInput} placeholder={t("bodyMention.pickerPlaceholder")} data-testid="mention-picker-input" autoFocus />
          <CommandList>
            <CommandEmpty>{t("bodyMention.pickerEmpty")}</CommandEmpty>
            {members.filter((m) => m.memberId).map((m) => (
              <CommandItem key={m.memberId} value={m.memberId} onSelect={() => close(m)} data-testid="mention-picker-item">
                <span className="truncate">{m.displayName || t("spaceMembers.unknownMember")}</span>
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </DialogContent>
    </Dialog>
  );
}
