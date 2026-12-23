import { describe, it, expect } from 'vitest'
import { evaluatePublishAbuse } from '../abuse-filter.js'

const OFF = { shrinkRatio: null, bannedWords: [] as string[] }

describe('evaluatePublishAbuse', () => {
  it('the permissive defaults never reject', () => {
    expect(evaluatePublishAbuse('a very long published page body here', '', OFF)).toEqual({ ok: true })
    expect(evaluatePublishAbuse(null, 'brand new page', OFF)).toEqual({ ok: true })
  })

  it('mass_delete rejects new text under shrinkRatio × published', () => {
    const published = 'x'.repeat(1000)
    expect(evaluatePublishAbuse(published, 'y'.repeat(150), { shrinkRatio: 0.2, bannedWords: [] })).toEqual({ ok: false, reason: 'mass_delete' })
    // just above the threshold
    expect(evaluatePublishAbuse(published, 'y'.repeat(250), { shrinkRatio: 0.2, bannedWords: [] })).toEqual({ ok: true })
  })

  it('mass_delete does not fire on a first publish (no published text to shrink from)', () => {
    expect(evaluatePublishAbuse(null, 'a', { shrinkRatio: 0.2, bannedWords: [] })).toEqual({ ok: true })
    expect(evaluatePublishAbuse('', 'a', { shrinkRatio: 0.2, bannedWords: [] })).toEqual({ ok: true })
  })

  it('rejects a newly added banned word, case-insensitively', () => {
    expect(evaluatePublishAbuse('hello world', 'hello world SPAMWORD', { shrinkRatio: null, bannedWords: ['spamword'] })).toEqual({ ok: false, reason: 'banned_content' })
    expect(evaluatePublishAbuse('hello world', 'hello world spamword', { shrinkRatio: null, bannedWords: ['SPAMWORD'] })).toEqual({ ok: false, reason: 'banned_content' })
  })

  it('an already published banned word does not block a later edit', () => {
    expect(evaluatePublishAbuse('this has spamword already', 'this has spamword already, plus a benign edit', { shrinkRatio: null, bannedWords: ['spamword'] })).toEqual({ ok: true })
  })

  it('banned words match whole tokens, not substrings', () => {
    expect(evaluatePublishAbuse('', 'a classroom note', { shrinkRatio: null, bannedWords: ['class'] })).toEqual({ ok: true })
    expect(evaluatePublishAbuse('', 'go to class', { shrinkRatio: null, bannedWords: ['class'] })).toEqual({ ok: false, reason: 'banned_content' })
  })

  it('mass_delete is checked before banned words (a wipe reports mass_delete)', () => {
    expect(evaluatePublishAbuse('x'.repeat(1000), 'spamword', { shrinkRatio: 0.2, bannedWords: ['spamword'] })).toEqual({ ok: false, reason: 'mass_delete' })
  })

  it('treats a shrinkRatio above 1 or at most 0 as off', () => {
    expect(evaluatePublishAbuse('x'.repeat(100), 'x'.repeat(100), { shrinkRatio: 1.5, bannedWords: [] })).toEqual({ ok: true })
    expect(evaluatePublishAbuse('x'.repeat(100), 'y'.repeat(10), { shrinkRatio: 0, bannedWords: [] })).toEqual({ ok: true })
  })
})

// Chinese, Japanese and Korean text has no spaces between words, so CJK banned words match as
// substrings. Latin words keep whole-token matching.
describe('banned words in non-word-segmented scripts (CJK → substring, Latin → token)', () => {
  const ban = (...words: string[]) => ({ shrinkRatio: null, bannedWords: words })

  it('banning 「ほげ」 rejects 「ほげほげです。」', () => {
    expect(evaluatePublishAbuse(null, 'ほげほげです。', ban('ほげ'))).toEqual({ ok: false, reason: 'banned_content' })
  })

  it('rejects the bare word', () => {
    expect(evaluatePublishAbuse(null, 'ほげ', ban('ほげ'))).toEqual({ ok: false, reason: 'banned_content' })
    expect(evaluatePublishAbuse(null, 'これは ほげ です', ban('ほげ'))).toEqual({ ok: false, reason: 'banned_content' })
  })

  it('a CJK word inside running text with no spaces at all is caught', () => {
    expect(evaluatePublishAbuse(null, '今日は良い天気なので出かけますが宣伝文句もあります', ban('宣伝'))).toEqual({ ok: false, reason: 'banned_content' })
    expect(evaluatePublishAbuse(null, '广告内容在这里', ban('广告'))).toEqual({ ok: false, reason: 'banned_content' })
    expect(evaluatePublishAbuse(null, '이것은광고입니다', ban('광고'))).toEqual({ ok: false, reason: 'banned_content' })
  })

  it('Latin words use word boundaries to avoid false positives', () => {
    expect(evaluatePublishAbuse(null, 'a classic assessment of the passage', ban('ass'))).toEqual({ ok: true })
    expect(evaluatePublishAbuse(null, 'that is ass', ban('ass'))).toEqual({ ok: false, reason: 'banned_content' })
  })

  it('a mixed list matches each word by its own script', () => {
    const cfg = ban('spam', 'スパム')
    expect(evaluatePublishAbuse(null, 'これはスパムメールです', cfg)).toEqual({ ok: false, reason: 'banned_content' })
    expect(evaluatePublishAbuse(null, 'this is spam', cfg)).toEqual({ ok: false, reason: 'banned_content' })
    expect(evaluatePublishAbuse(null, 'this is spamalot', cfg), 'the Latin word still needs its boundary').toEqual({ ok: true })
    expect(evaluatePublishAbuse(null, '普通の文章です', cfg)).toEqual({ ok: true })
  })

  it('CJK matching also flags only added occurrences', () => {
    // Added occurrences are found by comparing counts.
    expect(evaluatePublishAbuse('ほげほげです。', 'ほげほげです。追記しました。', ban('ほげ'))).toEqual({ ok: true })
    expect(evaluatePublishAbuse('ほげ ほげ', 'ほげ', ban('ほげ'))).toEqual({ ok: true })
  })

  it('rejects one more occurrence added to a page that already has the word', () => {
    expect(evaluatePublishAbuse('ほげ', 'ほげ ほげ', ban('ほげ'))).toEqual({ ok: false, reason: 'banned_content' })
  })

  it('a CJK word not present at all still publishes (no over-blocking)', () => {
    expect(evaluatePublishAbuse('前の本文', '普通の日本語の文章です。', ban('ほげ', '宣伝'))).toEqual({ ok: true })
  })

  it('the union of a tenant floor and a space overlay enforces both words', () => {
    // Each word in the merged list keeps its own matching mode.
    const union = ban('spam', 'ほげ') // floor: spam / overlay: the CJK term
    expect(evaluatePublishAbuse(null, 'ほげほげです。', union)).toEqual({ ok: false, reason: 'banned_content' })
    expect(evaluatePublishAbuse(null, 'buy spam now', union)).toEqual({ ok: false, reason: 'banned_content' })
  })

  it('the shrink ratio check works with CJK text', () => {
    const published = 'あ'.repeat(1000)
    expect(evaluatePublishAbuse(published, 'い'.repeat(150), { shrinkRatio: 0.2, bannedWords: ['ほげ'] })).toEqual({ ok: false, reason: 'mass_delete' })
    expect(evaluatePublishAbuse(published, 'い'.repeat(250), { shrinkRatio: 0.2, bannedWords: ['ほげ'] })).toEqual({ ok: true })
  })
})
