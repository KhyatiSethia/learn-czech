import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import {
  INTERVALS,
  MAX_BOX,
  buildQueue,
  countByStatus,
  dayNumber,
  filterCards,
  matchesQuery,
  parseCardData,
  readProgress,
  requeue,
  review,
  searchKey,
  speakableWord,
  statusOf,
  type Card,
  type CardState,
} from '../docs/.vitepress/theme/lib/flashcards'

const data = parseCardData(JSON.parse(readFileSync('docs/public/flashcards/cards.json', 'utf8')))

const card = (id: string, extra: Partial<Card> = {}): Card => ({
  id,
  cz: `${id} (F)`,
  en: id,
  level: 'A1',
  czs: '',
  ens: '',
  img: '',
  topic: 0,
  sub: '',
  say: id,
  official: true,
  ...extra,
})

describe('the shipped flashcard data', () => {
  it('has every card of the A1–A2 list, once', () => {
    expect(data.cards).toHaveLength(3377)
    expect(new Set(data.cards.map((c) => c.id)).size).toBe(3377)
    expect(data.topics).toHaveLength(25)
  })

  it('gives every card a level, a topic, an example and something to read aloud', () => {
    const levels = new Set(data.cards.map((c) => c.level))
    expect([...levels].sort()).toEqual(['A1', 'A2'])
    for (const c of data.cards) {
      expect(c.czs, c.id).toBeTruthy()
      expect(c.ens, c.id).toBeTruthy()
      expect(speakableWord(c), c.id).toBeTruthy()
      expect(data.topics[c.topic], c.id).toBeTruthy()
    }
    for (let i = 0; i < data.topics.length; i++) expect(data.cards.some((c) => c.topic === i), data.topics[i].title).toBe(true)
  })

  it('rejects data in an unknown format', () => {
    expect(() => parseCardData({ version: 2 })).toThrow()
    expect(() => parseCardData(null)).toThrow()
  })
})

describe('searching', () => {
  it('ignores case and accents', () => {
    expect(searchKey('  Židle ')).toBe('zidle')
    const chair = card('židle', { en: 'chair' })
    expect(matchesQuery(chair, 'zidle')).toBe(true)
    expect(matchesQuery(chair, 'CHAIR')).toBe(true)
    expect(matchesQuery(chair, 'table')).toBe(false)
  })

  it('finds real words in the shipped data', () => {
    const hits = filterCards(data.cards, { levels: ['A1', 'A2'], topics: [], query: 'nadrazi' })
    expect(hits.some((c) => c.cz.startsWith('nádraží'))).toBe(true)
  })

  it('filters by level and topic', () => {
    const cards = [card('a'), card('b', { level: 'A2' }), card('c', { topic: 1 })]
    expect(filterCards(cards, { levels: ['A2'], topics: [] }).map((c) => c.id)).toEqual(['b'])
    expect(filterCards(cards, { levels: ['A1', 'A2'], topics: [1] }).map((c) => c.id)).toEqual(['c'])
    expect(filterCards(cards, { levels: ['A1'], topics: [] }).map((c) => c.id)).toEqual(['a', 'c'])
  })
})

describe('spaced repetition', () => {
  const today = 20000

  it('moves a card up one box on Good and two on Easy', () => {
    const first = review(undefined, 'good', today)
    expect(first).toMatchObject({ box: 1, due: today + INTERVALS[1], reps: 1, lapses: 0 })
    const second = review(first, 'good', today + 1)
    expect(second).toMatchObject({ box: 2, due: today + 1 + INTERVALS[2], reps: 2 })
    expect(review(undefined, 'easy', today)).toMatchObject({ box: 2, due: today + INTERVALS[2] })
  })

  it('sends a missed card back to the start and counts the lapse', () => {
    const known: CardState = { box: 4, due: today, reps: 6, lapses: 0 }
    expect(review(known, 'again', today)).toEqual({ box: 0, due: today, reps: 7, lapses: 1 })
    expect(review(undefined, 'again', today).lapses).toBe(0)
  })

  it('keeps Hard cards in their box and shows them tomorrow', () => {
    expect(review({ box: 3, due: today, reps: 3, lapses: 0 }, 'hard', today)).toMatchObject({ box: 3, due: today + 1 })
    expect(review(undefined, 'hard', today)).toMatchObject({ box: 1, due: today + 1 })
  })

  it('never goes past the last box', () => {
    const top: CardState = { box: MAX_BOX, due: today, reps: 9, lapses: 0 }
    expect(review(top, 'easy', today).box).toBe(MAX_BOX)
    expect(review(top, 'good', today).due).toBe(today + INTERVALS[MAX_BOX])
  })

  it('names the state of a card', () => {
    expect(statusOf(undefined, today)).toBe('new')
    expect(statusOf({ box: 1, due: today, reps: 1, lapses: 0 }, today)).toBe('due')
    expect(statusOf({ box: 1, due: today + 1, reps: 1, lapses: 0 }, today)).toBe('learning')
    expect(statusOf({ box: 3, due: today + 7, reps: 3, lapses: 0 }, today)).toBe('known')
  })

  it('counts cards by state', () => {
    const cards = [card('a'), card('b'), card('c'), card('d')]
    const states: Record<string, CardState> = {
      b: { box: 1, due: today - 1, reps: 1, lapses: 0 },
      c: { box: 2, due: today + 3, reps: 2, lapses: 0 },
      d: { box: 5, due: today + 30, reps: 5, lapses: 0 },
    }
    expect(countByStatus(cards, states, today)).toEqual({ new: 1, due: 1, learning: 1, known: 1 })
  })
})

describe('the study queue', () => {
  const today = 100
  const cards = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => card(id))
  const states: Record<string, CardState> = {
    b: { box: 2, due: today, reps: 2, lapses: 0 },
    d: { box: 1, due: today - 3, reps: 1, lapses: 0 },
    f: { box: 3, due: today + 5, reps: 3, lapses: 0 },
  }

  it('puts the most overdue cards first, then new ones up to the limit, and skips cards not yet due', () => {
    expect(buildQueue(cards, states, today, { newLimit: 2 }).map((c) => c.id)).toEqual(['d', 'b', 'a', 'c'])
    expect(buildQueue(cards, states, today, { newLimit: 0 }).map((c) => c.id)).toEqual(['d', 'b'])
  })

  it('can mix the new cards', () => {
    let seed = 1
    const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647)
    const q = buildQueue(cards, states, today, { newLimit: 3, shuffle: true, rng }).map((c) => c.id)
    expect(q.slice(0, 2)).toEqual(['d', 'b'])
    expect(q.slice(2).sort()).toEqual(['a', 'c', 'e'])
  })

  it('brings a missed card back a few places later', () => {
    expect(requeue(['b', 'c', 'd', 'e'], 'a', 3)).toEqual(['b', 'c', 'd', 'a', 'e'])
    expect(requeue(['b'], 'a', 3)).toEqual(['b', 'a'])
    expect(requeue([], 'a', 3)).toEqual(['a'])
  })
})

describe('helpers', () => {
  it('reads both forms of a male/female pair aloud', () => {
    expect(speakableWord({ say: 'učitel / učitelka' })).toBe('učitel, učitelka')
    expect(speakableWord({ say: 'kniha' })).toBe('kniha')
  })

  it('keeps only well-formed saved progress', () => {
    const states = readProgress({ version: 1, states: { a: { box: 99, due: 5.2, reps: 2, lapses: 0 }, b: { box: 'x' }, c: null } })
    expect(states).toEqual({ a: { box: MAX_BOX, due: 5, reps: 2, lapses: 0 } })
    expect(readProgress(null)).toEqual({})
    expect(readProgress({ states: 3 })).toEqual({})
  })

  it('counts days on the local calendar', () => {
    const morning = new Date(2026, 3, 11, 0, 30)
    const night = new Date(2026, 3, 11, 23, 30)
    expect(dayNumber(morning)).toBe(dayNumber(night))
    expect(dayNumber(new Date(2026, 3, 12, 0, 1))).toBe(dayNumber(night) + 1)
  })
})
