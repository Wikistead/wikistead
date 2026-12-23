// Client-side mirror of the server's avatar type and size checks. An oversized still image is scaled down
// first. The server still validates the bytes.

export const AVATAR_MAX_BYTES = 512 * 1024;
export const AVATAR_TYPES = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
/** The longest side of a scaled-down avatar. Avatars are drawn at most a few dozen pixels wide. */
export const AVATAR_SCALE_PX = 512;

/** A refusal shaped like a server one, so the same code table words it. */
export class AvatarRefusal extends Error {
  readonly code: "image_too_large" | "unsupported_image";
  constructor(code: "image_too_large" | "unsupported_image") {
    super(code);
    this.name = "AvatarRefusal";
    this.code = code;
  }
}

export type Shrink = (file: Blob, maxSide: number) => Promise<Blob | null>;

/** Scale a still image down so its longest side is `maxSide`, re-encoded as JPEG. Null when the browser cannot. */
export const shrinkOnCanvas: Shrink = async (file, maxSide) => {
  if (typeof createImageBitmap !== "function" || typeof document === "undefined") return null;
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file); } catch { return null; }
  const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) { bitmap.close(); return null; }
  // JPEG has no transparency: paint white first so a transparent PNG does not turn black.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), "image/jpeg", 0.9));
};

/**
 * The bytes to upload, or an AvatarRefusal. An oversized GIF is refused, since scaling it would drop the
 * animation.
 */
export async function prepareAvatar(file: Blob, shrink: Shrink = shrinkOnCanvas): Promise<Blob> {
  if (!(AVATAR_TYPES as readonly string[]).includes(file.type)) throw new AvatarRefusal("unsupported_image");
  if (file.size <= AVATAR_MAX_BYTES) return file;
  if (file.type === "image/gif") throw new AvatarRefusal("image_too_large");
  const smaller = await shrink(file, AVATAR_SCALE_PX);
  if (!smaller || smaller.size > AVATAR_MAX_BYTES) throw new AvatarRefusal("image_too_large");
  return smaller;
}
