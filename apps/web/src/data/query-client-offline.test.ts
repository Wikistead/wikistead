// With `networkMode: "always"`, an offline fetch fails (isError) instead of pausing, so list screens
// show an error rather than their empty state.
import { describe, it, expect, afterEach } from "vitest";
import { QueryClient, QueryObserver, onlineManager } from "@tanstack/react-query";
import { queryClient } from "./queryClient";

afterEach(() => {
  onlineManager.setOnline(true); // never leak "offline" into another test file
});

// Runs one query on a fresh client with the app's defaultOptions.
async function observeOffline(shouldReject: boolean): Promise<{ fetchStatus: string; status: string }> {
  const client = new QueryClient({ defaultOptions: queryClient.getDefaultOptions() });
  const observer = new QueryObserver(client, {
    queryKey: [`971-offline-probe-${Math.random()}`],
    queryFn: () => (shouldReject ? Promise.reject(new Error("network unreachable")) : Promise.resolve("ok")),
    retry: false,
  });
  const settled = new Promise<{ fetchStatus: string; status: string }>((resolve) => {
    const unsubscribe = observer.subscribe((r) => {
      if (r.fetchStatus !== "fetching") {
        unsubscribe();
        resolve({ fetchStatus: r.fetchStatus, status: r.status });
      }
    });
  });
  observer.refetch();
  // A paused query never settles, so bound the wait.
  const timeout = new Promise<{ fetchStatus: string; status: string }>((resolve) =>
    setTimeout(() => resolve({ fetchStatus: "paused", status: "pending" }), 300));
  return Promise.race([settled, timeout]);
}

describe("offline queries fail instead of pausing", () => {
  it("sets networkMode to \"always\"", () => {
    expect(queryClient.getDefaultOptions().queries?.networkMode, "an offline browser will otherwise pause every list fetch instead of failing it")
      .toBe("always");
  });

  it("rejects an offline fetch instead of pausing it", async () => {
    onlineManager.setOnline(false);
    const r = await observeOffline(true);
    expect(r.fetchStatus, "the fetch runs while offline instead of pausing").not.toBe("paused");
    expect(r.status, "a failed fetch is an error, not a still-pending/empty state").toBe("error");
  });

  it("still resolves a successful fetch", async () => {
    onlineManager.setOnline(false);
    const r = await observeOffline(false);
    expect(r.status).toBe("success");
  });
});
