// `:w` / `:wq` while the connection is not live must wait, then publish, or say it was not published.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createLivenessGate } from "./task-save";
import { VIM_WRITE_WAIT_MS, writeWhenLive } from "./vim-write";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

function rig() {
  const gate = createLivenessGate();
  let live = false;
  const saved = vi.fn();
  const notPublished = vi.fn();
  const write = writeWhenLive({ isLive: () => live, whenLive: (ms) => gate.whenLive(ms), notPublished }, saved);
  const goLive = () => { live = true; gate.set({ live: true, reason: null }); };
  return { gate, write, saved, notPublished, goLive };
}

afterEach(() => vi.useRealTimers());

describe("vim write waits for the connection", () => {
  it("saves at once when already live", () => {
    const r = rig();
    r.goLive();
    r.write();
    expect(r.saved).toHaveBeenCalledTimes(1);
  });

  it("holds the write until the connection is live, then saves once", async () => {
    const r = rig();
    r.write();
    r.write(); // a second :w while waiting adds nothing
    expect(r.saved).not.toHaveBeenCalled();
    r.goLive();
    await Promise.resolve(); await Promise.resolve();
    expect(r.saved).toHaveBeenCalledTimes(1);
    expect(r.notPublished).not.toHaveBeenCalled();
  });

  it("says it was not saved when the connection never comes", async () => {
    vi.useFakeTimers();
    const r = rig();
    r.write();
    await vi.advanceTimersByTimeAsync(VIM_WRITE_WAIT_MS + 1);
    expect(r.saved).not.toHaveBeenCalled();
    expect(r.notPublished).toHaveBeenCalledTimes(1);
  });

  it("says it was not saved at once when the right to edit is gone", async () => {
    const r = rig();
    r.write();
    r.gate.set({ live: false, reason: "read-only" });
    await Promise.resolve(); await Promise.resolve();
    expect(r.saved).not.toHaveBeenCalled();
    expect(r.notPublished).toHaveBeenCalledTimes(1);
  });
});

// `:w` publishes, so its failure says the page was not published, in each language's word for publish
// (the one the publish toast uses), never "not saved".
describe("the failure message names publishing", () => {
  const dir = join(__dirname, "../i18n/locales");
  const locales = readdirSync(dir).filter((f) => f.endsWith(".json"));
  const read = (f: string) => JSON.parse(readFileSync(join(dir, f), "utf8")) as { toast: Record<string, string> };

  it("exists in every locale without saying 'not saved'", () => {
    expect(locales.length).toBe(12);
    for (const f of locales) {
      const toast = read(f).toast;
      expect(toast.vimWriteNotPublished, f).toBeTruthy();
      expect(toast.vimWriteNotSaved, f).toBeUndefined();
    }
  });

  it("uses the publish toast's wording in en and ja", () => {
    expect(read("en.json").toast.vimWriteNotPublished).toMatch(/^Not published:/);
    const ja = read("ja.json").toast;
    expect(ja.publishFailed).toBe("反映できませんでした");
    expect(ja.vimWriteNotPublished.startsWith(ja.publishFailed)).toBe(true);
    expect(ja.vimWriteNotPublished).not.toContain("保存");
  });
});
