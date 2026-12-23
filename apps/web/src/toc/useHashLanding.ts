import { useEffect, useRef, useState } from "react";
import type { Heading } from "../editor/headings";

// Scrolls to the heading named by the URL hash once it appears (content loads asynchronously), once
// per slug. A hash written by replaceHashWith is ignored, or a later edit would scroll back to it.
let selfWrittenSlug: string | null = null;

export function useHeadingHashLanding(headings: Heading[], jump: (from: number) => void): void {
  const handled = useRef<string | null>(null);
  // /p/x to /p/x#slug is a fragment navigation with no router transition, so listen for hashchange
  // (replaceState never fires it) to land on the new slug.
  const [hashTick, setHashTick] = useState(0);
  useEffect(() => {
    const onHash = () => { handled.current = null; selfWrittenSlug = null; setHashTick((t) => t + 1); };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  useEffect(() => {
    let slug = "";
    try { slug = decodeURIComponent(window.location.hash.slice(1)); } catch { return; /* malformed % */ }
    if (!slug) { handled.current = null; return; } // hash cleared (in-app nav) → re-arm
    if (handled.current === slug || selfWrittenSlug === slug) return;
    const h = headings.find((x) => x.slug === slug);
    if (!h) return;
    handled.current = slug;
    // Wait a frame for --wks-band-h. No cancel on cleanup: `headings` changes on every editor update,
    // so cancelling would drop the jump, which is safe after unmount anyway.
    requestAnimationFrame(() => jump(h.from));
  }, [headings, jump, hashTick]);
}

// Reflect a TOC/anchor jump in the URL with a hash-only replaceState, keeping history.state (used by
// react-router).
export function replaceHashWith(slug: string): void {
  selfWrittenSlug = slug;
  window.history.replaceState(window.history.state, "", `#${encodeURIComponent(slug)}`);
}
