import { stripDiacritics } from './text'

/* ------------------------------------------------------------------------------------------
 * Flashcards for the A1–A2 vocabulary of the Czech permanent residency exam.
 * Everything here is pure (no browser, no Vue) so it can be unit tested.
 * ---------------------------------------------------------------------------------------- */

export type Level = 'A1' | 'A2'
export const LEVELS: Level[] = ['A1', 'A2']

export interface Topic {
  /** Two-digit topic number, "00" … "24". */
  id: string
  /** Short name for buttons and lists. */
  title: string
  /** Full name, as in the spreadsheet. */
  full: string
}

export interface Card {
  id: string
  /** Czech headword with its grammar: "kniha (F)", "psát (impf) – píšu / píši". */
  cz: string
  en: string
  level: Level
  /** Example sentence in Czech and its translation. */
  czs: string
  ens: string
  /** A picture to look for or imagine. */
  img: string
  /** Index into CardData.topics. */
  topic: number
  /** English subtopic, may be empty. */
  sub: string
  /** The bare Czech word or phrase, for reading aloud. */
  say: string
  /** From the official exam word list (true) or the supplement (false). */
  official: boolean
}

export interface CardData {
  title: string
  topics: Topic[]
  cards: Card[]
}

const FIELDS = ['id', 'cz', 'en', 'level', 'czs', 'ens', 'img', 'topic', 'sub', 'say', 'official'] as const

/** Turn the compact JSON shipped in docs/public/flashcards into cards. Throws on anything unexpected. */
export function parseCardData(raw: unknown): CardData {
  const d = raw as { version?: number; title?: string; fields?: string[]; topics?: Topic[]; subs?: string[]; cards?: unknown[][] }
  if (!d || d.version !== 1 || !Array.isArray(d.cards) || !Array.isArray(d.topics) || !Array.isArray(d.subs)) {
    throw new Error('Unknown flashcard data format')
  }
  if (JSON.stringify(d.fields) !== JSON.stringify(FIELDS)) throw new Error('Unexpected flashcard fields')
  const topics = d.topics
  const subs = d.subs
  const cards = d.cards.map((row, i): Card => {
    const [id, cz, en, level, czs, ens, img, topic, sub, say, official] = row as [string, string, string, Level, string, string, string, number, number, string, number]
    if (typeof id !== 'string' || !id || typeof cz !== 'string' || !cz || typeof en !== 'string' || !en) throw new Error(`Bad card at row ${i}`)
    if (level !== 'A1' && level !== 'A2') throw new Error(`Bad level for ${id}`)
    if (!topics[topic]) throw new Error(`Bad topic for ${id}`)
    return { id, cz, en, level, czs, ens, img, topic, sub: subs[sub] ?? '', say: say || cz, official: official === 1 }
  })
  return { title: d.title ?? 'Flashcards', topics, cards }
}

/* ---- searching and filtering ---- */

/** Lower case without accents, so "zidle" finds "židle". */
export function searchKey(s: string): string {
  return stripDiacritics(s.normalize('NFC').toLowerCase()).replace(/\s+/g, ' ').trim()
}

export interface Filter {
  levels: Level[]
  /** Topic indexes; empty means every topic. */
  topics: number[]
  query?: string
}

export function matchesQuery(card: Card, query: string): boolean {
  const q = searchKey(query)
  if (!q) return true
  return searchKey(`${card.cz} ${card.en} ${card.say}`).includes(q)
}

export function filterCards(cards: readonly Card[], f: Filter): Card[] {
  const levels = new Set(f.levels)
  const topics = new Set(f.topics)
  return cards.filter((c) => levels.has(c.level) && (!topics.size || topics.has(c.topic)) && (!f.query || matchesQuery(c, f.query)))
}

/* ---- spaced repetition: Leitner boxes with due days ---- */

export type Grade = 'again' | 'hard' | 'good' | 'easy'

export interface CardState {
  /** 0 = just failed, higher = known for longer. */
  box: number
  /** Day number (see dayNumber) when the card should be shown again. */
  due: number
  reps: number
  lapses: number
}

/** Days until the next review for each box. */
export const INTERVALS = [0, 1, 3, 7, 14, 30, 60, 120] as const
export const MAX_BOX = INTERVALS.length - 1
/** From this box on a card counts as known. */
export const KNOWN_BOX = 3

/** Whole local days since 1 January 1970, so "due today" follows the learner's clock. */
export function dayNumber(d: Date = new Date()): number {
  return Math.floor((d.getTime() - d.getTimezoneOffset() * 60_000) / 86_400_000)
}

export function review(prev: CardState | undefined, grade: Grade, today: number): CardState {
  const box = prev?.box ?? 0
  const reps = (prev?.reps ?? 0) + 1
  const lapses = prev?.lapses ?? 0
  switch (grade) {
    case 'again':
      return { box: 0, due: today, reps, lapses: prev ? lapses + 1 : 0 }
    case 'hard': {
      const next = Math.max(1, Math.min(box, MAX_BOX))
      return { box: next, due: today + 1, reps, lapses }
    }
    case 'good': {
      const next = Math.min(MAX_BOX, box + 1)
      return { box: next, due: today + INTERVALS[next], reps, lapses }
    }
    case 'easy': {
      const next = Math.min(MAX_BOX, box + 2)
      return { box: next, due: today + INTERVALS[next], reps, lapses }
    }
  }
}

export type Status = 'new' | 'due' | 'learning' | 'known'

export function statusOf(state: CardState | undefined, today: number): Status {
  if (!state) return 'new'
  if (state.due <= today) return 'due'
  return state.box >= KNOWN_BOX ? 'known' : 'learning'
}

export function countByStatus(cards: readonly Card[], states: Readonly<Record<string, CardState>>, today: number): Record<Status, number> {
  const out: Record<Status, number> = { new: 0, due: 0, learning: 0, known: 0 }
  for (const c of cards) out[statusOf(states[c.id], today)] += 1
  return out
}

type Rng = () => number

function shuffled<T>(list: readonly T[], rng: Rng): T[] {
  const a = list.slice()
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1))
    ;[a[i], a[j]] = [a[j], a[i]]
  }
  return a
}

export interface QueueOptions {
  /** How many never-seen cards to add after the due ones. */
  newLimit: number
  /** Mix the new cards instead of keeping the list order. */
  shuffle?: boolean
  rng?: Rng
}

/** Cards to study now: everything due (most overdue first), then up to `newLimit` new cards. */
export function buildQueue(cards: readonly Card[], states: Readonly<Record<string, CardState>>, today: number, opts: QueueOptions): Card[] {
  const due = cards
    .filter((c) => statusOf(states[c.id], today) === 'due')
    .sort((a, b) => states[a.id].due - states[b.id].due || states[a.id].box - states[b.id].box)
  let fresh = cards.filter((c) => !states[c.id])
  if (opts.shuffle) fresh = shuffled(fresh, opts.rng ?? Math.random)
  return [...due, ...fresh.slice(0, Math.max(0, opts.newLimit))]
}

/** Put a missed card back a few places later in the queue, so it comes round again in this session. */
export function requeue<T>(queue: readonly T[], item: T, gap = 3): T[] {
  const at = Math.min(queue.length, Math.max(0, gap))
  return [...queue.slice(0, at), item, ...queue.slice(at)]
}

/* ---- reading aloud ---- */

/** What the speaker button reads for the Czech side: the bare word, both forms of a pair. */
export function speakableWord(card: Pick<Card, 'say'>): string {
  return card.say.replace(/\s*\/\s*/g, ', ').replace(/\s+/g, ' ').trim()
}

/* ---- saved progress ---- */

export interface SavedProgress {
  version: 1
  states: Record<string, CardState>
}

/** Read progress saved by an earlier version or an export, dropping anything malformed. */
export function readProgress(raw: unknown): Record<string, CardState> {
  const d = raw as Partial<SavedProgress> | null
  const out: Record<string, CardState> = {}
  if (!d || typeof d !== 'object' || !d.states || typeof d.states !== 'object') return out
  for (const [id, s] of Object.entries(d.states)) {
    if (s && Number.isFinite(s.box) && Number.isFinite(s.due)) {
      out[id] = {
        box: Math.max(0, Math.min(MAX_BOX, Math.round(s.box))),
        due: Math.round(s.due),
        reps: Number.isFinite(s.reps) ? s.reps : 0,
        lapses: Number.isFinite(s.lapses) ? s.lapses : 0,
      }
    }
  }
  return out
}
