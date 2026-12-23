// The avatar is checked before it is sent, and a large still image is scaled down instead of being
// refused with a generic error.
import { describe, expect, it, vi } from "vitest";
import { AVATAR_MAX_BYTES, AvatarRefusal, prepareAvatar } from "./avatar-file";
import { problemReasonKey } from "../data/problem-message";

const blob = (type: string, size: number) => new Blob([new Uint8Array(size)], { type });

describe("prepareAvatar", () => {
  it("passes an image under the cap through untouched, without scaling", async () => {
    const shrink = vi.fn();
    const f = blob("image/png", 1000);
    expect(await prepareAvatar(f, shrink)).toBe(f);
    expect(shrink).not.toHaveBeenCalled();
  });

  it("refuses a type the server would refuse, with the code the server would send", async () => {
    const err = await prepareAvatar(blob("image/svg+xml", 10)).catch((e) => e);
    expect(err).toBeInstanceOf(AvatarRefusal);
    expect(problemReasonKey(err)).toBe("errors.unsupportedImage");
  });

  it("scales a large still image down and uploads the smaller one", async () => {
    const small = blob("image/jpeg", 40_000);
    const shrink = vi.fn(async () => small);
    expect(await prepareAvatar(blob("image/jpeg", AVATAR_MAX_BYTES + 1), shrink)).toBe(small);
    expect(shrink).toHaveBeenCalledWith(expect.any(Blob), 512);
  });

  it("says the size limit when scaling is impossible or not enough", async () => {
    for (const shrink of [async () => null, async () => blob("image/jpeg", AVATAR_MAX_BYTES + 1)]) {
      const err = await prepareAvatar(blob("image/png", AVATAR_MAX_BYTES * 3), shrink).catch((e) => e);
      expect(problemReasonKey(err)).toBe("errors.imageTooLarge");
    }
  });

  it("refuses a large GIF instead of flattening its animation", async () => {
    const shrink = vi.fn();
    const err = await prepareAvatar(blob("image/gif", AVATAR_MAX_BYTES + 1), shrink).catch((e) => e);
    expect(problemReasonKey(err)).toBe("errors.imageTooLarge");
    expect(shrink).not.toHaveBeenCalled();
  });
});
