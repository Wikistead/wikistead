import { useEffect, useRef } from "react";

// The QR code an authenticator app scans, drawn with `qr-creator` (MIT, no dependencies). A
// hand-written encoder would have to get Reed-Solomon and mask selection right.
//
// Always black on white, ignoring theme tokens: an inverted code may not scan. The white quiet zone is
// part of the format, and scanners need it to find the edges.
export function QrCode({ value, size = 168, testId }: { value: string; size?: number; testId?: string }) {
  const host = useRef<HTMLDivElement>(null);

  // Loaded when a code is drawn. Importing it eagerly would fail: `qr-creator`'s UMD bundle touches `self` at load, which
  // breaks Node-based tests importing this file. It also keeps 126 KB out of the initial chunk.
  useEffect(() => {
    const el = host.current;
    if (!el) return;
    let live = true;
    void import("qr-creator").then(({ default: QrCreator }) => {
      if (!live || !host.current) return;
      host.current.replaceChildren();
      QrCreator.render(
        { text: value, radius: 0, ecLevel: "M", fill: "#000000", background: "#ffffff", size },
        host.current,
      );
    });
    return () => { live = false; };
  }, [value, size]);

  return (
    <div
      ref={host}
      // The quiet zone, in the same white as the modules' background.
      className="w-fit rounded-sm bg-white p-3"
      data-testid={testId}
      // The encoded text, so tests can check the content and not merely that an image appeared.
      data-qr-value={value}
      aria-hidden
    />
  );
}
