// One slow check is not an outage: it is logged and not reported. A sustained failure is reported exactly
// once, and so is its recovery.
import { describe, it, expect, vi } from 'vitest'
import { FailureReporter, FAILURES_TO_REPORT, SUCCESSES_TO_RECOVER } from '../failure-reporter.js'
import { pinoErrorCaptureHook, errorInLogArgs } from '@wikistead/hooks'

function make() {
  let t = 0
  const capture = vi.fn()
  const warn = vi.fn()
  return { capture, warn, r: new FailureReporter({ warn }, capture, () => (t += 10_000)) }
}
const boom = new Error('readiness ping timeout')
const messages = (capture: ReturnType<typeof vi.fn>) => capture.mock.calls.map(([e]) => (e as Error).message)

describe('FailureReporter', () => {
  it('logs isolated failures without reporting them, however many there are', () => {
    const { r, capture, warn } = make()
    for (let i = 0; i < 30; i++) { r.failed('search', boom); r.succeeded('search') }
    expect(capture).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(30)
    // The logger reports any Error it is handed at warn level, so the line must not carry one.
    for (const args of warn.mock.calls) expect(errorInLogArgs(args)).toBeNull()
    expect(pinoErrorCaptureHook).toBeTypeOf('function')
  })

  it('reports a sustained failure once, then its recovery once', () => {
    const { r, capture } = make()
    for (let i = 0; i < FAILURES_TO_REPORT - 1; i++) r.failed('db', boom)
    expect(capture).not.toHaveBeenCalled()
    for (let i = 0; i < 100; i++) r.failed('db', boom)
    expect(messages(capture)).toEqual([`db failed ${FAILURES_TO_REPORT} checks in a row: readiness ping timeout`])
    expect(r.isReported('db')).toBe(true)
    for (let i = 0; i < SUCCESSES_TO_RECOVER + 5; i++) r.succeeded('db')
    expect(capture).toHaveBeenCalledTimes(2)
    expect(messages(capture)[1]).toMatch(/^db recovered after \d+ s$/)
    expect(capture.mock.calls[1]![1]).toMatchObject({ level: 'info' })
    expect(r.isReported('db')).toBe(false)
  })

  it('one good check inside an outage does not end it or start a second report', () => {
    const { r, capture } = make()
    for (let round = 0; round < 5; round++) { for (let i = 0; i < 4; i++) r.failed('fga', boom); r.succeeded('fga') }
    expect(capture).toHaveBeenCalledTimes(1)
  })

  it('a second outage is reported again', () => {
    const { r, capture } = make()
    for (let round = 0; round < 2; round++) {
      for (let i = 0; i < 3; i++) r.failed('db', boom)
      for (let i = 0; i < 3; i++) r.succeeded('db')
    }
    expect(capture).toHaveBeenCalledTimes(4)
  })

  it('keeps dependencies apart, so one outage cannot hide another in the same issue', () => {
    const { r, capture } = make()
    for (let i = 0; i < 3; i++) { r.failed('search', boom); r.failed('db', boom) }
    expect(capture.mock.calls.map(([, ctx]) => ctx.fingerprint)).toEqual([['dependency-down', 'search'], ['dependency-down', 'db']])
  })
})
