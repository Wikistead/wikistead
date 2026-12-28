// The one loading state for content that arrives late (diagrams, images, embeds, page lists). Plain
// DOM, so CodeMirror widgets and the static Markdown renderer can both use it.
//
// Nothing is drawn for a fast load: the skeleton appears after SKELETON_DELAY_MS, and the sentence
// naming what is loading is added after SKELETON_LABEL_MS, which the live region then announces.
// Print never shows it (tokens.css), and reduced motion makes it static.
//
// CodeMirror: callers add no height handling of their own. Block widgets already observe their root
// with a ResizeObserver that calls requestMeasure.

export const SKELETON_DELAY_MS = 150;
export const SKELETON_LABEL_MS = 3000;
/** A frame or image that never reports back stops being covered after this. */
const MEDIA_GIVE_UP_MS = 30_000;

export type LoadingShape = "diagram" | "rect" | "rows";

// --- Last rendered sizes, for the session. ---

const SIZE_MAX = 200;
export interface Size { readonly width: number; readonly height: number }
const sizes = new Map<string, Size>();

export function rememberSize(key: string, size: Size): void {
  if (!(size.height > 0)) return;
  sizes.delete(key);
  sizes.set(key, size);
  while (sizes.size > SIZE_MAX) sizes.delete(sizes.keys().next().value!);
}

export const recallSize = (key: string): Size | undefined => sizes.get(key);

/** Tests only. */
export function resetSizesForTests(): void { sizes.clear(); }

/** Keep `key`'s size up to date from `el`, ignoring the times it shows a skeleton. */
export function trackSize(el: HTMLElement, key: string): void {
  if (typeof ResizeObserver === "undefined") return;
  new ResizeObserver(() => {
    if (el.querySelector(".wks-loading") || el.querySelector("[data-wks-placeholder]") || el.hasAttribute("data-wks-placeholder")) return;
    rememberSize(key, { width: el.offsetWidth, height: el.offsetHeight });
  }).observe(el);
}

// --- The block. ---

// Static markup, no user input. `--i` staggers the shimmer along the flow.
const DIAGRAM_SVG =
  '<svg class="wks-loading-diagram" viewBox="0 0 240 132" preserveAspectRatio="xMidYMid meet" aria-hidden="true" focusable="false">' +
  '<path class="wks-loading-line" d="M120 34v16M56 66V50h128v16M56 94v10"/>' +
  '<rect class="wks-loading-box" style="--i:0" x="82" y="4" width="76" height="30" rx="7"/>' +
  '<rect class="wks-loading-box" style="--i:1" x="18" y="66" width="76" height="28" rx="7"/>' +
  '<rect class="wks-loading-box" style="--i:2" x="146" y="66" width="76" height="28" rx="7"/>' +
  '<rect class="wks-loading-box" style="--i:3" x="28" y="104" width="56" height="24" rx="7"/>' +
  "</svg>";

export interface LoadingOptions {
  readonly shape: LoadingShape;
  /** The sentence naming what is loading (already translated). */
  readonly label: string;
  /** Height in px to hold from the start, usually the last rendered one. */
  readonly height?: number;
}

export function loadingBlock(opts: LoadingOptions): HTMLElement {
  const el = document.createElement("div");
  el.className = `wks-loading wks-loading-${opts.shape}`;
  el.setAttribute("role", "status");
  el.setAttribute("aria-busy", "true");
  el.setAttribute("data-testid", "loading-block");
  el.setAttribute("data-state", "pending");
  if (opts.height && opts.height > 0) {
    el.style.height = `${Math.round(opts.height)}px`;
    el.setAttribute("data-reserved", "");
  }
  const art = document.createElement("div");
  art.className = opts.shape === "rect" ? "wks-loading-art wks-shimmer" : "wks-loading-art";
  art.setAttribute("aria-hidden", "true");
  if (opts.shape === "diagram") art.innerHTML = DIAGRAM_SVG;
  else if (opts.shape === "rows") for (let i = 0; i < 3; i++) { const bar = document.createElement("span"); bar.className = "wks-loading-bar wks-shimmer"; art.appendChild(bar); }
  const label = document.createElement("span");
  label.className = "wks-loading-label";
  el.dataset.label = opts.label; // read by stripLoading
  el.append(art, label);
  // A block that was replaced or removed in the meantime is detached, so these are harmless then.
  setTimeout(() => el.setAttribute("data-state", "shown"), SKELETON_DELAY_MS);
  setTimeout(() => { el.setAttribute("data-state", "long"); label.textContent = opts.label; }, SKELETON_LABEL_MS);
  return el;
}

/**
 * Fill `container` with the skeleton and mark it as loading (`data-wks-placeholder`, which export waits
 * on). The caller replaces the content, or calls clearLoading.
 */
export function showLoading(container: HTMLElement, opts: LoadingOptions): void {
  container.setAttribute("data-wks-placeholder", "loading");
  container.replaceChildren(loadingBlock(opts));
}

/** Drop the loading mark, and the skeleton if it is still there. */
export function clearLoading(container: HTMLElement): void {
  if (container.getAttribute("data-wks-placeholder") === "loading") container.removeAttribute("data-wks-placeholder");
  for (const child of Array.from(container.children)) if (child.classList.contains("wks-loading")) child.remove();
}

// --- Failed. ---

export interface Retry { readonly label: string; readonly run: () => void }

/** What stands where content could not be had: the sentence, and a retry when trying again can help. */
export function failedNotice(message: string, retry?: Retry): HTMLElement {
  const el = document.createElement("div");
  el.className = "wks-failed";
  el.setAttribute("role", "status");
  el.setAttribute("data-testid", "failed-block");
  const text = document.createElement("span");
  text.textContent = message;
  el.appendChild(text);
  if (retry) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "wks-failed-retry";
    button.textContent = retry.label;
    // The press belongs to the button, not to the editor block around it.
    button.addEventListener("mousedown", (e) => { e.preventDefault(); e.stopPropagation(); });
    button.addEventListener("click", (e) => { e.preventDefault(); e.stopPropagation(); el.remove(); retry.run(); });
    el.appendChild(button);
  }
  return el;
}

// --- Images and frames. ---

/**
 * An iframe that keeps its box while loading: the skeleton lies over it until it loads. The frame may
 * not be in the document yet, so the cover is added when the delay is up. Returns a function that
 * removes it early.
 */
export function coverFrame(frame: HTMLIFrameElement, label: string): () => void {
  let cover: HTMLElement | null = null;
  let over = false;
  const done = () => {
    over = true;
    clearTimeout(show);
    clearTimeout(giveUp);
    frame.removeEventListener("load", done);
    cover?.remove();
    cover = null;
  };
  const show = setTimeout(() => {
    const parent = frame.parentElement;
    if (over || !parent) return;
    cover = loadingBlock({ shape: "rect", label });
    cover.classList.add("wks-loading-cover");
    cover.setAttribute("data-state", "shown");
    parent.classList.add("wks-loading-host");
    parent.appendChild(cover);
  }, SKELETON_DELAY_MS);
  const giveUp = setTimeout(done, MEDIA_GIVE_UP_MS);
  frame.addEventListener("load", done);
  return done;
}

/**
 * Stand in for an image until its bytes arrive. `sibling: true` puts a skeleton block before the image
 * (the parent must be ours to change). Without it only the image itself is styled, for the inline
 * thumbnail CodeMirror owns. `key` remembers the size for the next mount. `failed()` is for a source
 * that never arrives: a block says so and offers `retry`; a thumbnail keeps its alt text.
 */
export function imageLoading(img: HTMLImageElement, opts: { key: string; label: string; sibling: boolean; failure: { sentence: string; retry: Retry } }): { failed: () => void } {
  const size = recallSize(opts.key);
  let block: HTMLElement | null = null;
  let over = false;
  img.setAttribute("aria-busy", "true");
  if (opts.sibling && img.parentElement) {
    block = loadingBlock({ shape: "rect", label: opts.label, height: size?.height });
    block.classList.add("wks-loading-image");
    if (size) block.style.width = `${Math.round(size.width)}px`;
    img.classList.add("wks-loading-target");
    img.parentElement.insertBefore(block, img);
  }
  const inline = block ? null : setTimeout(() => img.classList.add("wks-loading-media"), SKELETON_DELAY_MS);
  if (!block && size) { img.style.width = `${Math.round(size.width)}px`; img.style.height = `${Math.round(size.height)}px`; }
  let notice: HTMLElement | null = null;
  const settle = () => {
    over = true;
    if (inline) clearTimeout(inline);
    clearTimeout(giveUp);
    block?.remove();
    img.classList.remove("wks-loading-target", "wks-loading-media");
    img.removeAttribute("aria-busy");
    if (!block) { img.style.width = ""; img.style.height = ""; }
  };
  const failed = () => {
    if (over) return;
    settle();
    if (!block) { if (!img.alt) img.alt = opts.failure.sentence; return; }
    notice = failedNotice(opts.failure.sentence, {
      label: opts.failure.retry.label,
      run: () => {
        img.classList.remove("wks-loading-target");
        imageLoading(img, opts);
        opts.failure.retry.run();
      },
    });
    img.classList.add("wks-loading-target");
    img.parentElement?.insertBefore(notice, img);
  };
  const giveUp = setTimeout(failed, MEDIA_GIVE_UP_MS);
  img.addEventListener("load", () => {
    settle();
    // It came after all.
    notice?.remove();
    notice = null;
    rememberSize(opts.key, { width: img.offsetWidth, height: img.offsetHeight });
  }, { once: true });
  return { failed };
}

/**
 * For a serialized copy (download, print): a block becomes its sentence, as before there were
 * skeletons, and images lose their loading styles.
 */
export function stripLoading(root: ParentNode): void {
  for (const button of Array.from(root.querySelectorAll(".wks-failed-retry"))) button.remove();
  for (const block of Array.from(root.querySelectorAll(".wks-loading"))) {
    if (block.classList.contains("wks-loading-image") || block.classList.contains("wks-loading-cover")) block.remove();
    else block.replaceWith((block as HTMLElement).dataset.label ?? "");
  }
  for (const el of Array.from(root.querySelectorAll(".wks-loading-target, .wks-loading-media"))) {
    el.classList.remove("wks-loading-target", "wks-loading-media");
    el.removeAttribute("aria-busy");
  }
}
