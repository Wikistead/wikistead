// Translates a failed request, preferring the problem code's message, then the status message, the
// caller's context ("Couldn't publish"), then a generic one. Codes live in problem-codes.json.
// Never render `err.message`, which is untranslated server text.
import table from "./problem-codes.json";
import { notify } from "../ui/toast";

type Translate = (key: string) => string;

const MESSAGES = table.messages as Record<string, string>;
const STATUS = table.status as Record<string, string>;

/** Errors a local handler has already put into words, so the global fallback stays quiet (see queryClient.ts). */
const claimed = new WeakSet<object>();

/** Mark an error as shown by its own screen. Every helper below claims what it words. */
export function claimError(err: unknown): void {
  if (err && typeof err === "object") claimed.add(err);
}

export function isClaimed(err: unknown): boolean {
  return !!err && typeof err === "object" && claimed.has(err);
}

function statusOf(err: unknown): number | undefined {
  const s = (err as { status?: unknown } | null | undefined)?.status;
  return typeof s === "number" ? s : undefined;
}

export function codeOf(err: unknown): string | undefined {
  const c = (err as { code?: unknown } | null | undefined)?.code;
  return typeof c === "string" && c !== "" ? c : undefined;
}

/** The message key for the error's code, or null when the code is unknown or adds nothing to the status. */
export function problemCodeKey(err: unknown): string | null {
  const code = codeOf(err);
  if (code && MESSAGES[code]) return MESSAGES[code]!;
  // Fallback for plan gates that have no specific message yet.
  if (code && code.endsWith("_not_entitled")) return MESSAGES.upgrade_required ?? null;
  return null;
}

/**
 * The key for why a request failed, or null if unknown. A TypeError without a status is a network
 * failure ("Failed to fetch").
 */
export function problemReasonKey(err: unknown): string | null {
  const byCode = problemCodeKey(err);
  if (byCode) return byCode;
  const status = statusOf(err);
  if (status === undefined) return err instanceof TypeError ? STATUS.network! : null;
  if (status >= 500) return STATUS["5xx"]!;
  if (status === 401 || status === 403 || status === 404 || status === 413 || status === 423 || status === 429) return STATUS[String(status)]!;
  if (status === 402) return STATUS["402"]!;
  return null;
}

/** A message for an inline error (form or dialog). Claims the error. */
export function problemMessage(err: unknown, t: Translate, contextKey?: string): string {
  claimError(err);
  const reason = problemReasonKey(err);
  if (reason) return t(reason);
  if (contextKey) return t(contextKey);
  const status = statusOf(err);
  const byStatus = status !== undefined ? STATUS[String(status)] : undefined;
  return t(byStatus ?? STATUS.generic!);
}

/** Toast a failure. With a title, the reason becomes the description. Claims the error. */
export function notifyProblem(err: unknown, t: Translate, titleKey?: string): void {
  claimError(err);
  const reason = problemReasonKey(err);
  if (titleKey) {
    if (reason) notify.error(t(titleKey), { description: t(reason) });
    else notify.error(t(titleKey));
    return;
  }
  notify.error(problemMessage(err, t));
}

/** Usage: `onError: problemToast(t, "toast.publishFailed")`. */
export const problemToast = (t: Translate, titleKey?: string) => (err: unknown): void => notifyProblem(err, t, titleKey);
