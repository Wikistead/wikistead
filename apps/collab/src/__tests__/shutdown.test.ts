import { describe, it, expect, vi } from "vitest";
import { makeShutdown } from "../shutdown.js";

function fakeServer(destroy: () => Promise<void>, docs: string[] = []) {
  const documents = new Map<string, unknown>(docs.map((d) => [d, {}]));
  return { destroy, documents } as never;
}

describe("collab graceful shutdown", () => {
  it("exits 0 without a fallback flush when destroy() finishes", async () => {
    const store = vi.fn(async () => {});
    const exit = vi.fn();
    const code = await makeShutdown({
      server: fakeServer(async () => {}, ["t:a:p:1"]),
      store,
      exit,
      log: () => {},
    })();
    expect(code).toBe(0);
    expect(store).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledWith(0);
  });

  it("flushes every resident document when destroy() outlives the deadline", async () => {
    const store = vi.fn(async (_name: string) => {});
    const exit = vi.fn();
    const code = await makeShutdown({
      server: fakeServer(() => new Promise(() => {}), ["t:a:p:1", "t:a:p:2"]),
      store,
      exit,
      deadlineMs: 10,
      log: () => {},
    })();
    expect(code).toBe(1);
    expect(store.mock.calls.map((c) => c[0])).toEqual(["t:a:p:1", "t:a:p:2"]);
    expect(exit).toHaveBeenCalledWith(1);
  });

  it("keeps flushing after one store fails", async () => {
    const store = vi.fn(async (name: string) => {
      if (name === "t:a:p:1") throw new Error("db down");
    });
    await makeShutdown({
      server: fakeServer(async () => { throw new Error("boom"); }, ["t:a:p:1", "t:a:p:2"]),
      store,
      exit: () => {},
      log: () => {},
    })();
    expect(store).toHaveBeenCalledTimes(2);
  });

  it("is idempotent across repeated signals", async () => {
    const destroy = vi.fn(async () => {});
    const sd = makeShutdown({ server: fakeServer(destroy), exit: () => {}, log: () => {} });
    await Promise.all([sd(), sd()]);
    expect(destroy).toHaveBeenCalledTimes(1);
  });
});
