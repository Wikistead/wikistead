import { useState, type CSSProperties } from "react";
import { colorFromString, initials } from "./avatar";
import { cn } from "../lib/utils";

// Shared avatar for users, space icons and collab cursors: the `src` picture, else an initials chip.
// The browser loads the picture directly (no server proxy, so no SSRF), and a failed load falls back
// to the chip.
export interface AvatarProps {
  // The string the chip is built from (initials and colour): a user's display name or a space name.
  name: string;
  // Optional picture URL; null/undefined shows the chip.
  src?: string | null;
  // Colour seed, which defaults to `name`. Pass a stable id (user sub, space id) so renames keep the colour.
  seed?: string;
  // Glyph override (emoji or short label) instead of the initials. `src` still wins.
  glyph?: string | null;
  size?: number; // px (width = height). Default 24.
  shape?: "circle" | "rounded"; // circle = person (default), rounded = space/object
  title?: string;
  className?: string;
  "data-testid"?: string;
}

// The glyph is drawn at this fixed size and scaled down with `transform: scale()`. Browsers enforce a
// minimum font size (about 10px in CJK locales in Chrome) on `font-size` but not on transforms, so this
// keeps the glyph-to-box ratio the same at every size.
const GLYPH_BASE_PX = 16;

export function Avatar({ name, src, seed, glyph, size = 24, shape = "circle", title, className, ...rest }: AvatarProps) {
  const [failed, setFailed] = useState(false);
  const showImg = src && !failed;
  const style: CSSProperties = {
    width: size,
    height: size,
    background: showImg ? undefined : colorFromString(seed ?? name),
  };
  // Constant glyph-to-box ratio (0.42 / 0.55) at every size, via transform instead of font-size.
  const glyphScale = (size * (glyph ? 0.55 : 0.42)) / GLYPH_BASE_PX;
  const cls = cn(
    // nowrap so a two-glyph monogram never wraps onto two rows.
    "inline-flex flex-none select-none items-center justify-center overflow-hidden whitespace-nowrap font-semibold uppercase leading-none text-white",
    shape === "rounded" ? "rounded-[24%]" : "rounded-full", // rounded square = object/space, circle = person
    className,
  );
  return (
    <span className={cls} style={style} data-tip={title ?? name} aria-label={title ?? name} role="img" data-testid={rest["data-testid"]}>
      {showImg ? (
        // referrerPolicy: don't leak the app URL to the IdP/CDN serving the picture.
        <img className="block h-full w-full object-cover" src={src} alt="" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
      ) : (
        // inline-block, since transforms do not apply to inline boxes. text-box trims to cap height and
        // baseline so flex centres the letter itself.
        <span className="inline-block leading-none [text-box:trim-both_cap_alphabetic]" style={{ fontSize: GLYPH_BASE_PX, transform: `scale(${glyphScale})` }}>
          {glyph || initials(name)}
        </span>
      )}
    </span>
  );
}
