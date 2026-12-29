export class DeadlineError extends Error {}

/** Rejects with a `DeadlineError` when `work` takes longer than `ms`. The work itself goes on. */
export async function withDeadline<T>(work: Promise<T>, ms: number, message = `no answer within ${ms} ms`): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new DeadlineError(message)), ms) })])
  } finally {
    clearTimeout(timer)
  }
}
