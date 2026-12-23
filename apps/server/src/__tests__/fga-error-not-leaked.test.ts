// Permission-store errors (statusCode 400 plus internal tuple text) must not reach callers. Checked at
// the tuple-write helpers every route goes through.
import { describe, it, expect } from 'vitest'
import { writeTuples, deleteTuples } from '@wikistead/authz'

/** A stand-in for the SDK's validation refusal: the shape (statusCode 400 + its own text). */
const refusing = (message: string) => ({
  write: async () => {
    throw Object.assign(new Error(message), { statusCode: 400, apiErrorCode: 'write_failed_due_to_invalid_input' })
  },
}) as never

const FGA_TEXT = "FGA API Validation Error: post write : Error cannot delete a tuple which does not exist: user: 'user:89e7', relation: 'viewer', object: 'space:demo_space'"

describe('permission store error text does not reach the caller', () => {
  for (const [label, run] of [
    ['writeTuples', () => writeTuples(refusing(FGA_TEXT), [{ user: 'user:x', relation: 'viewer', object: 'space:s' }])],
    ['deleteTuples', () => deleteTuples(refusing(FGA_TEXT), [{ user: 'user:x', relation: 'viewer', object: 'space:s' }])],
  ] as const) {
    it(`${label} has its message replaced and its cause kept`, async () => {
      const err = await run().then(() => null, (e: unknown) => e) as { message: string; code?: string; statusCode?: number; cause?: unknown };
      expect(err, 'still throws').toBeTruthy();
      expect(err.message, 'no FGA vocabulary in what the caller sees').not.toMatch(/FGA API|tuple|relation:/i);
      expect(err.code, 'a code the surface can translate').toBe('authz_write_refused');
    // The caller sent a valid request, so a rejected tuple set is a server bug.
      expect(err.statusCode, 'not reported as the caller\'s fault').toBe(500);
      expect((err.cause as { message?: string })?.message, 'the original is kept for the log').toContain('FGA API');
    });
  }

  it('other failures pass through unchanged', async () => {
    const boom = { write: async () => { throw Object.assign(new Error('connect ECONNREFUSED'), { statusCode: 503 }) } } as never;
    const err = await writeTuples(boom, [{ user: 'user:x', relation: 'viewer', object: 'space:s' }])
      .then(() => null, (e: unknown) => e) as { message: string; code?: string };
    expect(err.message, 'an outage keeps its own message').toContain('ECONNREFUSED');
    expect(err.code).toBeUndefined();
  });
});
