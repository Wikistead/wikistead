// The host's side of a block whose content arrives later. It owns every state short of success:
// loading (the shared skeleton, its sentence after a few seconds), late (an error with a retry, though
// a result that still comes is drawn) and failed (the same, with a retry). A macro supplies only how
// to load and how to draw, and picks up the right skeleton from its definition.
import { clearLoading, showMacroFailed, showMacroLoading, showPlaceholder } from "./placeholder";
import type { Macro } from "./registry";

/** After this long without a result the block offers a retry. */
export const GIVE_UP_MS = 60_000;

export interface WhenReady<T> {
  /** The macro, or its name. Its `loadingShape` (else `diagram`) picks the skeleton. */
  readonly macro: Macro | string;
  /** Identifies the source, so a block drawn before holds its height. */
  readonly key?: string;
  /** Fetch whatever the drawing needs. A rejection is a failure the reader can retry. */
  readonly load: () => Promise<T>;
  /** Put the result into `target`, replacing what is there. A throw means the source is wrong. */
  readonly draw: (value: T) => void | Promise<void>;
  /** What a throw from `draw` shows. Default: the shared "not valid" sentence. */
  readonly invalid?: (err: unknown) => void;
  /** True while an earlier drawing should stay up in place of the skeleton (a live preview). */
  readonly keep?: () => boolean;
  /** True once this request no longer matters (superseded or torn down). */
  readonly stale?: () => boolean;
}

export function renderWhenReady<T>(target: HTMLElement, o: WhenReady<T>): void {
  let attempt = 0;
  const run = () => {
    const mine = ++attempt;
    const over = () => mine !== attempt || !!o.stale?.();
    // A retry button must not stay above the drawing it is replacing.
    const unfail = () => {
      if (!target.querySelector(":scope > .wks-failed")) return;
      target.replaceChildren();
      target.removeAttribute("data-wks-placeholder");
    };
    unfail();
    if (!o.keep?.()) showMacroLoading(target, o.macro, o.key);
    const fail = (cause?: unknown) => { if (!over()) showMacroFailed(target, o.macro, run, cause); };
    const giveUp = setTimeout(() => fail(), GIVE_UP_MS);
    void o.load().then(async (value) => {
      if (over()) return;
      unfail();
      try {
        await o.draw(value);
        clearLoading(target);
      } catch (err) {
        if (over()) return;
        if (o.invalid) o.invalid(err);
        else showPlaceholder(target, o.macro, "invalid");
      } finally {
        clearTimeout(giveUp);
      }
    }, (err) => { clearTimeout(giveUp); fail(err); });
  };
  run();
}
