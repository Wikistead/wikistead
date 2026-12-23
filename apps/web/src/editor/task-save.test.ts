// The rule that decides whether a tick is saved, asked again, or reported. The browser half (a real
// socket that comes up late, a real database write that is slow) is guest-task-toggle.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLivenessGate, saveTaskToggle, TaskNotStoredError, TASK_SAVE_BUDGET_MS, type TaskFlip } from "./task-save";

const notStored = () => Object.assign(new Error("not stored"), { status: 409, code: "task_not_stored" });
const flipOf = (over: Partial<TaskFlip> = {}): TaskFlip => ({ apply: async () => {}, superseded: () => false, ...over });
const track = (p: Promise<unknown>) => {
  const out: { state: "pending" | "saved" | "failed"; error?: unknown } = { state: "pending" };
  p.then(() => { out.state = "saved"; }, (e) => { out.state = "failed"; out.error = e; });
  return out;
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("saveTaskToggle", () => {
  it("asks again when the server has not stored the flip yet", async () => {
    const post = vi.fn().mockRejectedValueOnce(notStored()).mockRejectedValueOnce(notStored()).mockResolvedValue({});
    const r = track(saveTaskToggle(flipOf(), post));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(r.state).toBe("saved");
    expect(post).toHaveBeenCalledTimes(3);
  });

  it("gives up with the server's own refusal once the budget is spent", async () => {
    const post = vi.fn().mockImplementation(async () => { throw notStored(); });
    const r = track(saveTaskToggle(flipOf(), post));
    await vi.advanceTimersByTimeAsync(TASK_SAVE_BUDGET_MS - 500);
    expect(r.state).toBe("pending");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r).toMatchObject({ state: "failed", error: { code: "task_not_stored" } });
  });

  it.each([
    ["no right to edit", { status: 403 }],
    ["unpublished prose in the draft", { status: 409, code: "task_draft_dirty" }],
    ["a sibling click already folded it", { status: 409, code: "task_burst" }],
  ])("asks once and reports it as it is (%s)", async (_name, err) => {
    const post = vi.fn().mockRejectedValue(Object.assign(new Error("x"), err));
    const r = track(saveTaskToggle(flipOf(), post));
    await vi.advanceTimersByTimeAsync(TASK_SAVE_BUDGET_MS * 2);
    expect(r).toMatchObject({ state: "failed", error: err });
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("sends nothing when the flip could not be written", async () => {
    const post = vi.fn();
    const r = track(saveTaskToggle(flipOf({ apply: async () => { throw new TaskNotStoredError(); } }), post));
    await vi.advanceTimersByTimeAsync(0);
    expect(r).toMatchObject({ state: "failed", error: { status: 409, code: "task_not_stored" } });
    expect(post).not.toHaveBeenCalled();
  });

  it("stops, with nothing to report, when a later click on the box takes over", async () => {
    let newer = false;
    const post = vi.fn().mockImplementation(async () => { newer = true; throw notStored(); });
    const r = track(saveTaskToggle(flipOf({ superseded: () => newer }), post));
    await vi.advanceTimersByTimeAsync(TASK_SAVE_BUDGET_MS);
    expect(r.state).toBe("saved");
    expect(post).toHaveBeenCalledTimes(1);
  });

  it("writes the flip on the click frame", () => {
    const apply = vi.fn(async () => {});
    void saveTaskToggle(flipOf({ apply }), async () => {});
    expect(apply).toHaveBeenCalledTimes(1); // synchronously, before any await settles
  });
});

describe("the liveness gate", () => {
  it("lets a waiting tick through when the connection comes up", async () => {
    const gate = createLivenessGate();
    const r = track(gate.whenLive(5_000).then((ok) => { if (!ok) throw new Error("no"); }));
    gate.set({ live: false, reason: "unauthenticated" }); // an ordinary step of every handshake
    gate.set({ live: false, reason: "syncing" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(r.state).toBe("pending");
    gate.set({ live: true, reason: null });
    await vi.advanceTimersByTimeAsync(0);
    expect(r.state).toBe("saved");
  });

  it("answers no at the timeout", async () => {
    const answer = createLivenessGate().whenLive(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(answer).resolves.toBe(false);
  });

  it.each(["read-only", "at-capacity"] as const)("does not wait for a state that will not fix itself: %s", async (reason) => {
    const gate = createLivenessGate();
    const waiting = gate.whenLive(5_000);
    gate.set({ live: false, reason });
    await expect(waiting).resolves.toBe(false);
    await expect(gate.whenLive(5_000)).resolves.toBe(false);
  });

  it("answers no to everyone waiting when the connection is torn down, and starts over", async () => {
    const gate = createLivenessGate();
    gate.set({ live: true, reason: null });
    gate.close();
    const waiting = gate.whenLive(5_000);
    gate.close();
    await expect(waiting).resolves.toBe(false);
  });
});
