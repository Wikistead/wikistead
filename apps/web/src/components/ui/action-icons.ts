import { Download, Plus, RefreshCw, RotateCcw, Share2, Trash2, Upload, UserPlus, Copy } from "lucide-react";

/**
 * One icon per action concept, app-wide, so the same action never gets two different glyphs.
 * Plain Save / Cancel / Done / Close buttons have no icon. Usage is checked by action-icons.test.ts.
 */
export const ACTION_ICONS = {
  share: Share2,
  invite: UserPlus,
  copy: Copy,
  add: Plus,
  delete: Trash2,
  restore: RotateCcw,
  retry: RefreshCw,
  download: Download,
  upload: Upload,
} as const;

export type ActionConcept = keyof typeof ACTION_ICONS;
