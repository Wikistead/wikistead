// useMutation that marks an error as claimed when a local handler takes it (`onError` passed to `mutate`,
// or a rejected `mutateAsync`). The fallback in queryClient.ts toasts only unclaimed errors, so each
// failure shows once. Use this instead of TanStack's useMutation (`pnpm lint:mutation-error-paths`).
import { useCallback, useMemo } from "react";
import {
  useMutation as useTanstackMutation,
  type DefaultError,
  type MutateOptions,
  type UseMutationOptions,
  type UseMutationResult,
} from "@tanstack/react-query";
import { claimError } from "./problem-message";

export function useMutation<TData = unknown, TError = DefaultError, TVariables = void, TContext = unknown>(
  options: UseMutationOptions<TData, TError, TVariables, TContext>,
): UseMutationResult<TData, TError, TVariables, TContext> {
  const result = useTanstackMutation(options);
  const { mutate, mutateAsync } = result;
  const claimingMutate = useCallback(
    (variables: TVariables, opts?: MutateOptions<TData, TError, TVariables, TContext>) => {
      const onError = opts?.onError;
      if (!onError) return mutate(variables, opts);
      return mutate(variables, {
        ...opts,
        onError: (...args: Parameters<typeof onError>) => {
          claimError(args[0]);
          return onError(...args);
        },
      });
    },
    [mutate],
  );
  const claimingMutateAsync = useCallback(
    (variables: TVariables, opts?: MutateOptions<TData, TError, TVariables, TContext>) =>
      mutateAsync(variables, opts).catch((err: unknown) => {
        claimError(err);
        throw err;
      }),
    [mutateAsync],
  );
  return useMemo(
    () => ({ ...result, mutate: claimingMutate, mutateAsync: claimingMutateAsync }) as UseMutationResult<TData, TError, TVariables, TContext>,
    [result, claimingMutate, claimingMutateAsync],
  );
}
