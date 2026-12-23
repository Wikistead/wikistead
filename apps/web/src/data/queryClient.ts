import { MutationCache, QueryClient } from "@tanstack/react-query";
import i18n from "i18next";
import { isClaimed, problemMessage } from "./problem-message";
import { notify } from "../ui/toast";

/**
 * Fallback toast for failed mutations no screen handled. Waits one macrotask so local handlers can claim
 * the error first (see mutation.ts).
 */
export function mutationErrorFallback(err: unknown, schedule: (fn: () => void) => void = (fn) => { setTimeout(fn, 0); }): void {
  schedule(() => {
    if (isClaimed(err)) return;
    notify.error(problemMessage(err, (k) => i18n.t(k)));
  });
}

export const queryClient = new QueryClient({
  mutationCache: new MutationCache({ onError: (err) => mutationErrorFallback(err) }),
  defaultOptions: {
    // The default "online" mode pauses fetches while offline, leaving screens in their empty state.
    // "always" lets them fail and show an error.
    queries: { staleTime: 30_000, retry: 1, refetchOnWindowFocus: false, networkMode: "always" },
    // Same for mutations, so they reach the "offline" message.
    mutations: { networkMode: "always" },
  },
});
