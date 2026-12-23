// Topics: a space's pages the viewer can see, grouped by meaning and named from their titles.
//
// Computed per request over the viewer's visible pages only, since topic names are built from page words and must not
// leak titles the viewer cannot open. Deterministic spherical k-means (k ≈ √(n/2), at most 12), with names from class-based
// TF-IDF over each group's titles (as in BERTopic).
import { createHash } from 'node:crypto'

export interface TopicInput { id: string; title: string; vector: number[] }
export interface Topic { name: string; terms: string[]; pages: { id: string; title: string }[] }

export const TOPICS_MAX_PAGES = 5000
const MAX_K = 12
const ITERATIONS = 25
const NAME_TERMS = 3

function normalize(v: number[]): number[] {
  const n = Math.sqrt(v.reduce((s, x) => s + x * x, 0)) || 1
  return v.map((x) => x / n)
}
export function dot(a: number[], b: number[]): number {
  let s = 0
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!
  return s
}

// A small seeded PRNG (mulberry32), seeded from the page ids: the same visible set always yields the same topics.
function rng(seed: number): () => number {
  let t = seed >>> 0
  return () => {
    t = (t + 0x6d2b79f5) >>> 0
    let r = Math.imul(t ^ (t >>> 15), 1 | t)
    r = (r + Math.imul(r ^ (r >>> 7), 61 | r)) ^ r
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296
  }
}

export function chooseK(n: number): number {
  return Math.max(1, Math.min(MAX_K, Math.round(Math.sqrt(n / 2))))
}

/** Spherical k-means (cosine). Returns the cluster index of each input. */
export function kmeans(vectors: number[][], k: number, seedKey: string): number[] {
  const n = vectors.length
  if (n === 0) return []
  const xs = vectors.map(normalize)
  const rand = rng(createHash('sha256').update(seedKey).digest().readUInt32LE(0))
  // k-means++ seeding on cosine distance.
  const centers: number[][] = [xs[Math.floor(rand() * n)]!]
  while (centers.length < Math.min(k, n)) {
    const d = xs.map((x) => Math.max(0, 1 - Math.max(...centers.map((c) => dot(x, c)))))
    const total = d.reduce((s, x) => s + x, 0)
    if (total === 0) break
    let r = rand() * total
    let pick = 0
    for (; pick < n - 1; pick++) { r -= d[pick]!; if (r <= 0) break }
    centers.push(xs[pick]!)
  }
  let assign = new Array<number>(n).fill(0)
  for (let it = 0; it < ITERATIONS; it++) {
    const next = xs.map((x) => {
      let best = 0, bestSim = -Infinity
      centers.forEach((c, j) => { const s = dot(x, c); if (s > bestSim) { bestSim = s; best = j } })
      return best
    })
    const changed = next.some((a, i) => a !== assign[i])
    assign = next
    for (let j = 0; j < centers.length; j++) {
      const members = xs.filter((_, i) => assign[i] === j)
      if (members.length === 0) continue
      const sum = new Array<number>(xs[0]!.length).fill(0)
      for (const m of members) m.forEach((x, i) => { sum[i]! += x })
      centers[j] = normalize(sum)
    }
    if (!changed && it > 0) break
  }
  return assign
}

const segmenter = new Intl.Segmenter(['ja', 'en'], { granularity: 'word' })
const STOP = new Set(['the', 'and', 'for', 'with', 'from', 'into', 'about', 'of', 'to', 'in', 'on', 'a', 'an', 'is', 'are', 'の', 'に', 'は', 'を', 'が', 'と', 'で', 'も', 'や', 'へ', 'から', 'まで'])

export function titleTerms(title: string): string[] {
  const out: string[] = []
  for (const s of segmenter.segment(title.toLowerCase())) {
    if (!s.isWordLike) continue
    const w = s.segment.trim()
    if (!w || STOP.has(w) || /^\d+$/.test(w)) continue
    // One Latin letter carries no meaning. One CJK character often does.
    if (w.length < 2 && /^[\p{Script=Latin}]$/u.test(w)) continue
    out.push(w)
  }
  return out
}

/** Class-based TF-IDF over each cluster's titles: tf(t, c) · log(1 + A / f(t)), A = average terms per cluster. */
export function clusterTerms(titlesByCluster: string[][]): string[][] {
  const tf = titlesByCluster.map((titles) => {
    const m = new Map<string, number>()
    for (const t of titles) for (const w of titleTerms(t)) m.set(w, (m.get(w) ?? 0) + 1)
    return m
  })
  const freq = new Map<string, number>()
  let totalTerms = 0
  for (const m of tf) for (const [w, c] of m) { freq.set(w, (freq.get(w) ?? 0) + c); totalTerms += c }
  const avg = tf.length ? totalTerms / tf.length : 0
  return tf.map((m) => {
    const size = [...m.values()].reduce((s, c) => s + c, 0) || 1
    return [...m.entries()]
      .map(([w, c]) => ({ w, score: (c / size) * Math.log(1 + avg / freq.get(w)!) }))
      .sort((a, b) => b.score - a.score || a.w.localeCompare(b.w))
      .slice(0, NAME_TERMS)
      .map((x) => x.w)
  })
}

/** Group the inputs (all of them visible to the viewer) into named topics, largest first. */
export function computeTopics(inputs: TopicInput[]): Topic[] {
  if (inputs.length === 0) return []
  const sorted = [...inputs].sort((a, b) => a.id.localeCompare(b.id))
  const assign = kmeans(sorted.map((p) => p.vector), chooseK(sorted.length), sorted.map((p) => p.id).join(','))
  const groups = new Map<number, TopicInput[]>()
  sorted.forEach((p, i) => groups.set(assign[i]!, [...(groups.get(assign[i]!) ?? []), p]))
  const clusters = [...groups.values()]
  const terms = clusterTerms(clusters.map((c) => c.map((p) => p.title)))
  return clusters
    .map((c, i) => ({ name: terms[i]!.join(' · '), terms: terms[i]!, pages: c.map((p) => ({ id: p.id, title: p.title })) }))
    .sort((a, b) => b.pages.length - a.pages.length || a.name.localeCompare(b.name))
}

// Keyed on the visible set (ids and embedded content), so topics are never served to someone who sees less.
export function topicsCacheKey(tenantId: string, spaceId: string, visible: { id: string; contentHash: string }[]): string {
  const h = createHash('sha256')
  for (const p of [...visible].sort((a, b) => a.id.localeCompare(b.id))) h.update(p.id).update(':').update(p.contentHash).update('\n')
  return `${tenantId}|${spaceId}|${h.digest('hex')}`
}

/** Faint similarity edges among nodes the viewer can already see: top 3 per node above a cosine floor. */
export function similarityEdges(nodes: { id: string; vector: number[] }[], opts: { perNode?: number; threshold?: number } = {}): { from: string; to: string }[] {
  const perNode = opts.perNode ?? 3
  const threshold = opts.threshold ?? 0.8
  const xs = nodes.map((n) => ({ id: n.id, v: normalize(n.vector) }))
  const seen = new Set<string>()
  const out: { from: string; to: string }[] = []
  for (const a of xs) {
    const near = xs.filter((b) => b.id !== a.id).map((b) => ({ id: b.id, s: dot(a.v, b.v) }))
      .filter((x) => x.s >= threshold).sort((x, y) => y.s - x.s || x.id.localeCompare(y.id)).slice(0, perNode)
    for (const b of near) {
      const [from, to] = a.id < b.id ? [a.id, b.id] : [b.id, a.id]
      const k = `${from}\n${to}`
      if (seen.has(k)) continue
      seen.add(k)
      out.push({ from, to })
    }
  }
  return out
}
