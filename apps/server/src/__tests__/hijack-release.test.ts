// hijackWithRelease hijacks the reply and releases req.db even when the handler throws.
import { describe, it, expect, vi } from 'vitest'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { hijackWithRelease } from '../hijack-release.js'

function fakeReqReply() {
  const release = vi.fn(async () => {})
  const hijack = vi.fn()
  const req = { db: { release } } as unknown as FastifyRequest
  const reply = { hijack } as unknown as FastifyReply
  return { req, reply, hijack, release }
}

describe('hijackWithRelease', () => {
  it('hijacks, runs the handler and releases req.db', async () => {
    const { req, reply, hijack, release } = fakeReqReply()
    const handler = vi.fn(async () => {})

    await hijackWithRelease(req, reply, handler)

    expect(hijack).toHaveBeenCalledOnce()
    expect(handler).toHaveBeenCalledOnce()
    expect(release).toHaveBeenCalledOnce()
    // hijack must happen before the handler writes to reply.raw.
    expect(hijack.mock.invocationCallOrder[0]).toBeLessThan(handler.mock.invocationCallOrder[0])
  })

  it('releases req.db when the handler throws', async () => {
    const { req, reply, release } = fakeReqReply()
    const boom = new Error('provider blew up mid-stream')
    const handler = vi.fn(async () => { throw boom })

    await expect(hijackWithRelease(req, reply, handler)).rejects.toThrow(boom)
    expect(release).toHaveBeenCalledOnce()
  })
})
