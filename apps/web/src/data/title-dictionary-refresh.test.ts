// An invalidation ping during the first dictionary fetch must trigger a new fetch. React Query merges it
// into the in-flight fetch, which the server answers empty while it fills its cache.
import { describe, it, expect } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { refreshTitleDictionary } from "./queries";

type Dict = { entries: { id: string; title: string }[] };

function deferred<T>() {
  let resolveFn!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolveFn = r; });
  return { promise, resolve: resolveFn };
}

async function pingDuringFirstFetch(refresh: (qc: QueryClient) => Promise<void>) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const first = deferred<Dict>();
  let calls = 0;
  const observer = new QueryObserver<Dict>(qc, {
    queryKey: ["title-dictionary"],
    queryFn: () => {
      calls += 1;
      // First answer is the empty cold-cache response.
      return calls === 1 ? first.promise : Promise.resolve({ entries: [{ id: "t", title: "Target" }] });
    },
  });
  const unsub = observer.subscribe(() => {});
  await Promise.resolve();
  expect(calls, "the first fetch is in flight").toBe(1);

  const refreshed = refresh(qc); // the ping, before the first answer arrives
  first.resolve({ entries: [] });
  await refreshed;
  await new Promise((r) => setTimeout(r, 0));
  const data = qc.getQueryData<Dict>(["title-dictionary"]);
  unsub();
  qc.clear();
  return { calls, data };
}

describe("refreshTitleDictionary", () => {
  it("refetches after a ping during the first fetch", async () => {
    const { calls, data } = await pingDuringFirstFetch(refreshTitleDictionary);
    expect(calls, "a second fetch was made").toBe(2);
    expect(data?.entries.map((e) => e.id)).toEqual(["t"]);
  });

  it("shows that a bare invalidateQueries loses the ping", async () => {
    const { calls, data } = await pingDuringFirstFetch((qc) => qc.invalidateQueries({ queryKey: ["title-dictionary"] }));
    expect(calls).toBe(1);
    expect(data?.entries).toEqual([]);
  });
});
