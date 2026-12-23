// The guest editing surface's image uploader.
//
// Enables paste, drop and /image for edit-link guests, using the member helper. A page-link guest does
// not know the space, so it uses the page-addressed presign path. View-link guests get no uploader.
import type { Bearer } from "../data/apiClient";
import { uploadAttachment } from "../attachments/useAttachments";

export type ImageUploader = (file: File, onProgress?: (loaded: number, total: number) => void) => Promise<{ ref: string; alt: string } | null>;

export function guestImageUploader(capability: "view" | "edit", pageId: string, bearer: Bearer): ImageUploader | undefined {
  if (capability !== "edit") return undefined;
  return async (file: File, onProgress?: (loaded: number, total: number) => void) => {
    const { id, filename } = await uploadAttachment(null, pageId, bearer, file, onProgress);
    return { ref: `wks-attachment:${id}`, alt: filename };
  };
}
