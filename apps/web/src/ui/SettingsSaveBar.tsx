import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { UNSAFE_NavigationContext, useLocation, type Navigator } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { Button } from "./Button";
import { ConfirmDialog } from "./dialogs";
import { announce } from "./announcer";
import { useBeforeUnloadGuard } from "../editor/unsyncedSignal";

// How settings save: single-gesture controls (switch, select, radio) save at once and toast. Typed
// inputs go through `useDirtyForm` and this bar, one per section, since sections often use different
// endpoints.
//
// Leaving a dirty section asks first: `beforeunload` for closing the tab, a ConfirmDialog for in-app
// navigation. `useBlocker` needs a data router, so `useUnsavedChangesGuard` wraps the navigator's
// push/replace/go instead. Back/Forward (`popstate`) is not intercepted.

export type DirtyForm<T> = {
  /** Current (edited) values. */
  values: T;
  /** The last loaded or saved values. `reset()` returns to these. */
  baseline: T;
  setField: <K extends keyof T>(key: K, value: T[K]) => void;
  setValues: (next: T | ((prev: T) => T)) => void;
  dirty: boolean;
  saving: boolean;
  /** The error the last `save()` failed with, cleared on the next save or edit. */
  error: unknown;
  /** Runs `onSave`. On success the saved values become the baseline. Resolves to whether it succeeded. */
  save: () => Promise<boolean>;
  /** Discard edits. */
  reset: () => void;
  /** Dirtiness right now, which the last render may not reflect. After `save()` resolves and before the re-render,
   *  the navigation guard must not block. */
  isDirty: () => boolean;
};

const jsonEqual = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/**
 * Edit state for one settings section. `initial` is the server value. When it changes and the user has
 * not edited anything, the form follows it. After edits, only the baseline moves, so a background
 * refetch never wipes what they typed.
 */
export function useDirtyForm<T>({
  initial,
  onSave,
  isEqual = jsonEqual,
}: {
  initial: T;
  onSave: (values: T) => unknown;
  isEqual?: (a: T, b: T) => boolean;
}): DirtyForm<T> {
  const [baseline, setBaseline] = useState(initial);
  const [values, setValuesState] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const dirty = !isEqual(values, baseline);

  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const lastInitial = useRef(initial);
  useEffect(() => {
    if (isEqual(initial, lastInitial.current)) return;
    lastInitial.current = initial;
    setBaseline(initial);
    if (!dirtyRef.current) setValuesState(initial);
  }, [initial, isEqual]);

  const setValues = useCallback((next: T | ((prev: T) => T)) => {
    setError(null);
    setValuesState(next);
  }, []);
  const setField = useCallback(<K extends keyof T>(key: K, value: T[K]) => {
    setError(null);
    setValuesState((prev) => ({ ...prev, [key]: value }));
  }, []);

  const valuesRef = useRef(values);
  valuesRef.current = values;
  const baselineRef = useRef(baseline);
  baselineRef.current = baseline;
  const isEqualRef = useRef(isEqual);
  isEqualRef.current = isEqual;
  const isDirty = useCallback(() => !isEqualRef.current(valuesRef.current, baselineRef.current), []);
  const onSaveRef = useRef(onSave);
  onSaveRef.current = onSave;
  const savingRef = useRef(false);
  const save = useCallback(async () => {
    if (savingRef.current) return false;
    savingRef.current = true;
    const submitted = valuesRef.current;
    setSaving(true);
    setError(null);
    try {
      await onSaveRef.current(submitted);
      // Synchronous, so `if (await form.save()) navigate(...)` is not blocked before the re-render.
      baselineRef.current = submitted;
      setBaseline(submitted);
      return true;
    } catch (e) {
      setError(e);
      return false;
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }, []);
  const reset = useCallback(() => {
    setError(null);
    setValuesState(baseline);
  }, [baseline]);

  return { values, baseline, setField, setValues, dirty, saving, error, save, reset, isDirty };
}

// ---- in-app navigation guard -------------------------------------------------------------------

type Guard = { request: (retry: () => void) => void };
type Install = { guards: Guard[]; restore: () => void };
const installs = new WeakMap<Navigator, Install>();

function targetPathname(to: unknown): string | undefined {
  if (typeof to === "string") return to.split(/[?#]/)[0] || undefined;
  if (to && typeof to === "object" && "pathname" in to) {
    const p = (to as { pathname?: unknown }).pathname;
    return typeof p === "string" ? p : undefined;
  }
  return undefined;
}

// One wrapper per navigator, shared by all active guards. A wrapper per guard would break when guards
// unmount out of order.
function attach(navigator: Navigator, guard: Guard, currentPathname: () => string): () => void {
  let entry = installs.get(navigator);
  if (!entry) {
    const { push, replace, go } = navigator;
    const created: Install = {
      guards: [],
      restore: () => {
        navigator.push = push;
        navigator.replace = replace;
        navigator.go = go;
      },
    };
    const ask = (run: () => void) => {
      const g = created.guards[created.guards.length - 1];
      if (g) g.request(run);
      else run();
    };
    // Same-pathname navigations (query or hash changes) keep the section mounted, so they pass.
    navigator.push = (to, state, opts) => {
      const run = () => push.call(navigator, to, state, opts);
      const p = targetPathname(to);
      if (p === undefined || p === currentPathname()) run();
      else ask(run);
    };
    navigator.replace = (to, state, opts) => {
      const run = () => replace.call(navigator, to, state, opts);
      const p = targetPathname(to);
      if (p === undefined || p === currentPathname()) run();
      else ask(run);
    };
    navigator.go = (delta) => {
      const run = () => go.call(navigator, delta);
      if (delta === 0) run();
      else ask(run);
    };
    entry = created;
    installs.set(navigator, entry);
  }
  const e = entry;
  e.guards.push(guard);
  return () => {
    e.guards = e.guards.filter((g) => g !== guard);
    if (e.guards.length === 0) {
      e.restore();
      installs.delete(navigator);
    }
  };
}

/**
 * While `when` is true, hold in-app navigations that leave the current screen. `blocked` is true while
 * one is held. `proceed()` performs it and `stay()` drops it. Same shape as react-router's `useBlocker`.
 */
export function useUnsavedChangesGuard(
  when: boolean,
  /** Optional synchronous check at navigation time. `false` lets the navigation through before `when`
   *  catches up. */
  isActive?: () => boolean,
): { blocked: boolean; proceed: () => void; stay: () => void } {
  const { navigator } = useContext(UNSAFE_NavigationContext);
  const location = useLocation();
  const pathnameRef = useRef(location.pathname);
  pathnameRef.current = location.pathname;
  const [pending, setPending] = useState<(() => void) | null>(null);
  const isActiveRef = useRef(isActive);
  isActiveRef.current = isActive;

  useEffect(() => {
    if (!when) return;
    const request = (retry: () => void) => {
      if (isActiveRef.current && !isActiveRef.current()) retry();
      else setPending(() => retry);
    };
    return attach(navigator, { request }, () => pathnameRef.current);
  }, [when, navigator]);
  // A navigation held when the guard turns off (edits saved or reverted) is performed, never dropped.
  useEffect(() => {
    if (when || !pending) return;
    setPending(null);
    pending();
  }, [when, pending]);

  const proceed = useCallback(() => {
    const run = pending;
    setPending(null);
    run?.();
  }, [pending]);
  const stay = useCallback(() => setPending(null), []);
  return { blocked: pending !== null, proceed, stay };
}

// ---- the bar ------------------------------------------------------------------------------------

/**
 * One settings section's save bar: nothing until the form is dirty, then a notice, Cancel and Save.
 * It also owns that section's unsaved-changes prompts.
 */
export function SettingsSaveBar({ form, testId = "settings-save-bar" }: {
  /** The section's `useDirtyForm()` result (only these fields are read). */
  form: Pick<DirtyForm<unknown>, "dirty" | "saving" | "error" | "save" | "reset" | "isDirty">;
  testId?: string;
}) {
  const { t } = useTranslation();
  const guard = useUnsavedChangesGuard(form.dirty, form.isDirty);
  useBeforeUnloadGuard(form.dirty);
  // Announce a successful save through the polite live region, since the bar just disappears. A failed
  // save shows its own role="alert" notice.
  const wasSaving = useRef(false);
  useEffect(() => {
    if (wasSaving.current && !form.saving && form.error == null && !form.dirty) announce(t("toast.saved"));
    wasSaving.current = form.saving;
  }, [form.saving, form.error, form.dirty, t]);
  return (
    <>
      {form.dirty && (
        <div data-testid={testId} role="group" aria-label={t("settingsForm.unsaved")}
          className="mt-4 flex flex-wrap items-center justify-end gap-2">
          {/* A failed save replaces the notice, so the user sees why the bar is still here. */}

          {form.error != null ? (
            <span role="alert" data-testid={`${testId}-error`} className="mr-auto text-xs text-destructive">
              {t("settingsForm.saveFailed")}
            </span>
          ) : (
            <span className="mr-auto text-xs text-fg-dim">{t("settingsForm.unsaved")}</span>
          )}
          <Button size="sm" variant="default" data-testid={`${testId}-cancel`} disabled={form.saving}
            onClick={form.reset}>
            {t("common.cancel")}
          </Button>
          <Button size="sm" variant="primary" data-testid={`${testId}-save`} disabled={form.saving}
            aria-busy={form.saving || undefined} onClick={() => void form.save()}>
            {form.saving && <Loader2 size={14} aria-hidden className="animate-spin" />}
            {t("common.save")}
          </Button>
        </div>
      )}
      <ConfirmDialog
        open={guard.blocked}
        title={t("settingsForm.leaveTitle")}
        message={t("settingsForm.leaveMessage")}
        confirmLabel={t("settingsForm.leaveConfirm")}
        confirmTestId={`${testId}-leave-confirm`}
        onClose={guard.stay}
        onConfirm={guard.proceed}
      />
    </>
  );
}
