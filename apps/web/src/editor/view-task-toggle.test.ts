// The rules of a view-mode tick, run against a real Y.Text and the real save loop.
// Only the server is a stand-in: a scripted answer per request.
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { createViewTaskToggler } from "./view-task-toggle";
import { createLivenessGate, saveTaskToggle, TASK_SAVE_RETRY_MS, type TaskFlip } from "./task-save";

const PUBLISHED = "- [ ] a\n- [ ] b\n";
const notStored = () => Object.assign(new Error("not stored"), { status: 409, code: "task_not_stored" });
const burst = () => Object.assign(new Error("burst"), { status: 409, code: "task_burst" });
const dirty = () => Object.assign(new Error("dirty"), { status: 409, code: "task_draft_dirty" });

type Answer = "ok" | (() => Error);

function rig(opts: { live?: boolean; draft?: string } = {}) {
  const doc = new Y.Doc();
  const text = doc.getText("content");
  text.insert(0, opts.draft ?? PUBLISHED);
  const gate = createLivenessGate();
  let live = opts.live ?? true;
  if (live) gate.set({ live: true, reason: null });
  const answers: Answer[] = [];
  const requests: { index: number; to: boolean; draft: string }[] = [];
  const toasts: string[] = [];
  const unsaved: boolean[] = [];
  const reverts: number[] = [];
  const toggler = createViewTaskToggler({
    text: () => text,
    isLive: () => live,
    whenLive: (ms) => gate.whenLive(ms),
    published: () => PUBLISHED,
    // The hosts' shape (routes.tsx): `task_burst` is saved. Anything else is reported and rethrown.
    onToggleTask: (index: number, flip: TaskFlip, checked: boolean) =>
      saveTaskToggle(flip, async () => {
        requests.push({ index, to: !checked, draft: text.toString() });
        await Promise.resolve();
        const a = answers.shift() ?? "ok";
        if (a !== "ok") throw a();
      }).catch((e: { code?: string }) => {
        if (e?.code === "task_burst") return;
        toasts.push(e?.code ?? "error");
        throw e;
      }),
    onUnsaved: (v) => unsaved.push(v),
  });
  const click = (index: number, checked: boolean) => toggler.toggle(index, checked, () => reverts.push(index));
  return {
    text, gate, answers, requests, toasts, unsaved, reverts, toggler, click,
    goLive() { live = true; gate.set({ live: true, reason: null }); },
  };
}
const settle = () => vi.advanceTimersByTimeAsync(TASK_SAVE_RETRY_MS * 3);

afterEach(() => { vi.useRealTimers(); });

describe("a view-mode tick", () => {
  it("is written into the draft on the click frame when connected, and asked for at once", async () => {
    const r = rig();
    r.click(0, false);
    expect(r.text.toString(), "synchronously, inside the click").toBe("- [x] a\n- [ ] b\n");
    await Promise.resolve(); // the request leaves in the same task: no timer, no wait on anything
    expect(r.requests).toEqual([{ index: 0, to: true, draft: "- [x] a\n- [ ] b\n" }]);
  });

  it("waits for the connection, and counts as unsaved while it waits", async () => {
    vi.useFakeTimers();
    const r = rig({ live: false });
    r.click(1, false);
    await settle();
    expect(r.unsaved).toEqual([true]);
    expect(r.text.toString(), "nothing is written into a connection the server is not receiving").toBe(PUBLISHED);
    expect(r.requests).toEqual([]);

    r.goLive();
    await settle();
    expect(r.text.toString()).toBe("- [ ] a\n- [x] b\n");
    expect(r.requests).toHaveLength(1);
    expect(r.unsaved).toEqual([true, false]);
    expect(r.toasts).toEqual([]);
  });

  it("counts as unsaved while the server is asked again, and is not reported when it is saved", async () => {
    vi.useFakeTimers();
    const r = rig();
    r.answers.push(notStored, notStored);
    r.click(0, false);
    await settle();
    await settle();
    expect(r.requests).toHaveLength(3);
    expect(r.unsaved).toEqual([true, false]);
    expect(r.toasts).toEqual([]);
    expect(r.reverts).toEqual([]);
  });

  it("retries only `task_not_stored` and counts `task_burst` as saved", async () => {
    vi.useFakeTimers();
    const r = rig();
    r.answers.push(burst);
    r.click(0, false);
    await settle();
    expect(r.requests).toHaveLength(1);
    expect(r.toasts).toEqual([]);
  });

  it("stops asking again once a newer click on the box has taken over", async () => {
    vi.useFakeTimers();
    const r = rig();
    r.answers.push(notStored, "ok");
    r.click(0, false); // first request: not stored
    await Promise.resolve(); await Promise.resolve();
    r.click(0, true); // the user unticks it before the retry
    await settle();
    expect(r.requests.map((q) => q.to), "the first click's retry is never sent").toEqual([true, false]);
    expect(r.text.toString()).toBe(PUBLISHED);
    expect(r.toasts).toEqual([]);
  });

  it("lets a waiting tick that is overtaken write nothing, and the newest click settle the box", async () => {
    vi.useFakeTimers();
    const r = rig({ live: false });
    r.answers.push(burst); // the second click's request finds the draft and published agreeing (unticked)
    r.click(0, false); // tick ...
    r.click(0, true);  // ... and untick, both before the connection is up
    r.goLive();
    await settle();
    expect(r.text.toString()).toBe(PUBLISHED);
    expect(r.requests).toEqual([{ index: 0, to: false, draft: PUBLISHED }]);
    expect(r.reverts).toEqual([]);
    expect(r.toasts).toEqual([]);
    expect(r.unsaved.at(-1)).toBe(false);
  });

  it("on failure only the newest click reverts, and the draft resyncs to published", async () => {
    vi.useFakeTimers();
    const r = rig();
    r.answers.push(dirty, dirty);
    r.click(0, false);
    r.click(0, true);
    await settle();
    expect(r.reverts).toEqual([0]);
    expect(r.text.toString()).toBe(PUBLISHED);
  });

  it("puts the visible box back but leaves the draft alone when the click wrote nothing into it", async () => {
    vi.useFakeTimers();
    const draft = "- [x] a\n- [ ] b\n"; // the draft already diverges at this box
    const r = rig({ draft });
    r.answers.push(dirty);
    r.click(0, false); // expects " " in the draft, finds "x": writes nothing
    await settle();
    expect(r.reverts).toEqual([0]);
    expect(r.text.toString()).toBe(draft);
  });

  it("is dropped without a message when the page goes away while it waits", async () => {
    vi.useFakeTimers();
    const r = rig({ live: false });
    r.click(0, false);
    await settle();
    r.toggler.dispose();
    r.gate.close(); // the connection's teardown, as on unmount
    await settle();
    expect(r.toasts, "a message now would be shown on the next page").toEqual([]);
    expect(r.reverts).toEqual([]);
    expect(r.unsaved).toEqual([true, false]);
    expect(r.requests).toEqual([]);
  });

  it("keeps asking for a drafted tick when the page goes away, so the flip is folded", async () => {
    vi.useFakeTimers();
    const r = rig();
    r.answers.push(notStored, notStored, "ok");
    r.click(0, false);
    await Promise.resolve(); await Promise.resolve();
    r.toggler.dispose(); // in-app navigation while the request is being asked again
    await settle();
    await settle();
    expect(r.requests, "asked until the server stored it").toHaveLength(3);
    expect(r.toasts).toEqual([]);
    expect(r.text.toString(), "the flip stays, and published now has it too").toBe("- [x] a\n- [ ] b\n");
  });

  it("reports an unsaved tick after the page went away, without repairing it", async () => {
    vi.useFakeTimers();
    const r = rig();
    for (let i = 0; i < 100; i++) r.answers.push(notStored);
    r.click(0, false);
    await Promise.resolve(); await Promise.resolve();
    r.toggler.dispose();
    await vi.advanceTimersByTimeAsync(11_000);
    expect(r.toasts, "the host's message, which is not tied to the page").toEqual(["task_not_stored"]);
    expect(r.reverts, "the box it would put back is gone").toEqual([]);
  });

  it("waits through a new connection for the same page", async () => {
    vi.useFakeTimers();
    const r = rig({ live: false });
    r.click(0, false);
    await settle();
    r.gate.set({ live: false, reason: "connecting" }); // the old connection's teardown, as the Editor does it
    await settle();
    r.goLive(); // the new one
    await settle();
    expect(r.requests).toHaveLength(1);
    expect(r.text.toString()).toBe("- [x] a\n- [ ] b\n");
    expect(r.toasts).toEqual([]);
  });

  it("is put back and reported when the connection does not come in time", async () => {
    vi.useFakeTimers();
    const r = rig({ live: false });
    r.click(0, false);
    await vi.advanceTimersByTimeAsync(11_000);
    expect(r.toasts).toEqual(["task_not_stored"]);
    expect(r.reverts).toEqual([0]);
    expect(r.unsaved).toEqual([true, false]);
  });
});
