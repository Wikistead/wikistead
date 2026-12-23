// notify.success/info/error map an optional `action` onto Sonner. Without options, Sonner still gets
// exactly one argument.
import { describe, it, expect, vi, beforeEach } from "vitest";

const success = vi.fn();
const error = vi.fn();
const plain = Object.assign(vi.fn(), {
  success: (...a: unknown[]) => success(...a),
  error: (...a: unknown[]) => error(...a),
  warning: vi.fn(),
  dismiss: vi.fn(),
});
vi.mock("sonner", () => ({ toast: plain, Toaster: () => null }));
vi.mock("../components/ui/sonner", () => ({ Toaster: () => null }));

const { notify } = await import("./toast");

beforeEach(() => { success.mockClear(); error.mockClear(); plain.mockClear(); });

type SonnerAction = { label: string; onClick: (e?: unknown) => void };

describe("offers an undo-style action through notify options", () => {
  it("success() forwards the action label and wires its onClick", () => {
    const undo = vi.fn();
    notify.success("Moved to trash", { action: { label: "Undo", onClick: undo } });
    expect(success).toHaveBeenCalledTimes(1);
    const [title, opts] = success.mock.calls[0] as [string, { action: SonnerAction }];
    expect(title).toBe("Moved to trash");
    expect(opts.action.label).toBe("Undo");
    // Sonner calls the action's onClick with the click event. Ours ignores it and runs the callback.
    opts.action.onClick({});
    expect(undo).toHaveBeenCalledTimes(1);
  });

  it("info() and error() accept the same options", () => {
    const retry = vi.fn();
    notify.info("Link copied", { description: "d", duration: 8000 });
    notify.error("Could not save", { action: { label: "Retry", onClick: retry } });
    expect(plain).toHaveBeenCalledExactlyOnceWith("Link copied", { description: "d", duration: 8000 });
    const [, opts] = error.mock.calls[0] as [string, { action: SonnerAction }];
    opts.action.onClick();
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("without options the Sonner call keeps its single-argument shape", () => {
    notify.success("Saved");
    notify.error("Failed");
    notify.info("Note");
    expect(success.mock.calls[0]).toEqual(["Saved"]);
    expect(error.mock.calls[0]).toEqual(["Failed"]);
    expect(plain.mock.calls[0]).toEqual(["Note"]);
  });
});
