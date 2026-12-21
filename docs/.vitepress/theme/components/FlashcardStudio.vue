<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { withBase } from 'vitepress'
import {
  LEVELS,
  buildQueue,
  countByStatus,
  dayNumber,
  filterCards,
  readProgress,
  requeue,
  review,
  speakableWord,
  statusOf,
  type Card,
  type CardData,
  type CardState,
  type Grade,
  type Level,
  type Topic,
  parseCardData,
} from '../lib/flashcards'
import { initSpeech, speak, stopSpeaking } from '../lib/speech'
import { useStore } from '../lib/store'
import SpeakButton from './SpeakButton.vue'
import AudioNotice from './AudioNotice.vue'

type Direction = 'cz-en' | 'en-cz'
interface FlashPrefs {
  levels: Level[]
  direction: Direction
  newPerSession: number
  shuffle: boolean
  autoRead: boolean
}

const KEYS = { progress: 'czech.flashcards.v1', prefs: 'czech.flashcards.prefs.v1' }
const DOWNLOADS = [
  { file: 'Czech_A1-A2_residency_vocabulary.apkg', name: 'Anki deck', note: 'A1 and A2 decks by topic, both directions' },
  { file: 'Czech_A1-A2_Quizlet_by_topic.zip', name: 'Quizlet sets', note: 'One import file per level and topic' },
  { file: 'Czech_A1-A2_residency_vocabulary.xlsx', name: 'Spreadsheet', note: 'Every word, one sheet per topic' },
  { file: 'Czech_A1-A2_vocabulary.csv', name: 'CSV', note: 'For Google Sheets and other apps' },
]

const store = useStore()
const { prefs: speechPrefs } = store

const data = ref<CardData | null>(null)
const failed = ref('')
const states = ref<Record<string, CardState>>({})
const today = ref(dayNumber())
const prefs = ref<FlashPrefs>({ levels: ['A1', 'A2'], direction: 'cz-en', newPerSession: 20, shuffle: false, autoRead: true })

function load<T>(key: string): T | null {
  try {
    const raw = localStorage.getItem(key)
    return raw ? (JSON.parse(raw) as T) : null
  } catch {
    return null
  }
}
function save(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
  } catch {
    /* storage full or blocked: studying still works, it just is not remembered */
  }
}
const saveStates = () => save(KEYS.progress, { version: 1, states: states.value })
watch(prefs, (p) => save(KEYS.prefs, p), { deep: true })

onMounted(async () => {
  store.init()
  initSpeech()
  states.value = readProgress(load(KEYS.progress))
  const p = load<Partial<FlashPrefs>>(KEYS.prefs)
  if (p) {
    const levels = Array.isArray(p.levels) ? p.levels.filter((l): l is Level => LEVELS.includes(l as Level)) : []
    prefs.value = { ...prefs.value, ...p, levels: levels.length ? levels : ['A1', 'A2'] }
  }
  window.addEventListener('keydown', onKey)
  try {
    const res = await fetch(withBase('/flashcards/cards.json'))
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    data.value = parseCardData(await res.json())
  } catch (e) {
    failed.value = e instanceof Error ? e.message : String(e)
  }
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey)
  stopSpeaking()
})

// ---- overview ----
const topics = computed(() => data.value?.topics ?? [])
const inLevels = computed(() => (data.value ? filterCards(data.value.cards, { levels: prefs.value.levels, topics: [] }) : []))
const totals = computed(() => countByStatus(inLevels.value, states.value, today.value))
const byTopic = computed(() =>
  topics.value.map((t, i) => {
    const cards = inLevels.value.filter((c) => c.topic === i)
    const counts = countByStatus(cards, states.value, today.value)
    return { topic: t, index: i, cards, counts, desc: describeTopic(t, cards), known: cards.length ? counts.known / cards.length : 0 }
  }),
)
// A line under each topic name: its first few subtopics, or else its full title when that adds something.
function describeTopic(t: Topic, cards: Card[]): string {
  const subs = [...new Set(cards.map((c) => c.sub).filter(Boolean))]
  if (subs.length) return subs.slice(0, 5).join(' · ') + (subs.length > 5 ? ' …' : '')
  return t.full !== t.title ? t.full : ''
}
const studyLabel = computed(() => {
  const t = totals.value
  const parts = [t.due ? `${t.due} due` : '', t.new ? `${Math.min(t.new, prefs.value.newPerSession)} new` : ''].filter(Boolean)
  return parts.length ? `Study ${parts.join(' + ')}` : 'Study again'
})
function toggleLevel(l: Level) {
  const has = prefs.value.levels.includes(l)
  if (has && prefs.value.levels.length === 1) return
  prefs.value.levels = has ? prefs.value.levels.filter((x) => x !== l) : LEVELS.filter((x) => x === l || prefs.value.levels.includes(x))
}
const topicName = (c: Card) => topics.value[c.topic]?.title ?? ''

// ---- study ----
interface Session {
  title: string
  scope: number | null
  queue: Card[]
  done: number
  again: number
  reviewed: number
  flipped: boolean
}
const session = ref<Session | null>(null)
const view = ref<'home' | 'study' | 'browse'>('home')
const current = computed(() => session.value?.queue[0] ?? null)
const studyRoot = ref<HTMLElement | null>(null)

function scopeCards(scope: number | null): Card[] {
  if (!data.value) return []
  return filterCards(data.value.cards, { levels: prefs.value.levels, topics: scope === null ? [] : [scope] })
}
function startStudy(scope: number | null, cram = false) {
  today.value = dayNumber()
  const cards = scopeCards(scope)
  const queue = cram
    ? cards.slice().sort((a, b) => (states.value[a.id]?.due ?? 0) - (states.value[b.id]?.due ?? 0)).slice(0, Math.max(prefs.value.newPerSession, 20))
    : buildQueue(cards, states.value, today.value, { newLimit: prefs.value.newPerSession, shuffle: prefs.value.shuffle })
  session.value = {
    title: scope === null ? 'All topics' : `${topics.value[scope].id} ${topics.value[scope].title}`,
    scope,
    queue,
    done: 0,
    again: 0,
    reviewed: 0,
    flipped: false,
  }
  view.value = 'study'
  nextTick(() => {
    window.scrollTo({ top: 0 })
    studyRoot.value?.focus()
    readFront()
  })
}
function exitStudy() {
  stopSpeaking()
  session.value = null
  view.value = 'home'
}
function sayWord(card: Card) {
  return speak(speakableWord(card), 'cs', {
    id: `flash:${card.id}`,
    rate: speechPrefs.value.rate,
    voices: { cs: speechPrefs.value.csVoice, en: speechPrefs.value.enVoice },
  })
}
function readFront() {
  const c = current.value
  if (c && prefs.value.autoRead && prefs.value.direction === 'cz-en') void sayWord(c)
}
function flip() {
  const s = session.value
  if (!s || !current.value || s.flipped) return
  s.flipped = true
  if (prefs.value.autoRead && prefs.value.direction === 'en-cz') void sayWord(current.value)
}
function grade(g: Grade) {
  const s = session.value
  const card = current.value
  if (!s || !card || !s.flipped) return
  states.value = { ...states.value, [card.id]: review(states.value[card.id], g, today.value) }
  saveStates()
  s.reviewed += 1
  const rest = s.queue.slice(1)
  if (g === 'again') {
    s.again += 1
    s.queue = requeue(rest, card, 3)
  } else {
    s.done += 1
    s.queue = rest
  }
  s.flipped = false
  nextTick(readFront)
}
function moreCards() {
  if (session.value) startStudy(session.value.scope)
}

const GRADES: { g: Grade; label: string; key: string }[] = [
  { g: 'again', label: 'Again', key: '1' },
  { g: 'hard', label: 'Hard', key: '2' },
  { g: 'good', label: 'Good', key: '3' },
  { g: 'easy', label: 'Easy', key: '4' },
]
function nextLabel(g: Grade): string {
  const c = current.value
  if (!c) return ''
  const days = review(states.value[c.id], g, today.value).due - today.value
  if (days <= 0) return 'again now'
  if (days === 1) return 'tomorrow'
  if (days < 30) return `in ${days} days`
  const months = Math.round(days / 30)
  return months === 1 ? 'in a month' : `in ${months} months`
}
const progressPct = computed(() => {
  const s = session.value
  if (!s) return 0
  const total = s.done + s.queue.length
  return total ? Math.round((s.done / total) * 100) : 100
})

function onKey(e: KeyboardEvent) {
  if (view.value !== 'study' || !session.value) return
  const t = e.target as HTMLElement | null
  if (t && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return
  // Space and Enter on a focused button already press that button.
  if (t && /^(BUTTON|A)$/.test(t.tagName) && (e.key === ' ' || e.key === 'Enter')) return
  if (e.key === 'Escape') {
    exitStudy()
    return
  }
  if (!current.value) return
  if (!session.value.flipped && (e.key === ' ' || e.key === 'Enter')) {
    e.preventDefault()
    flip()
    return
  }
  if (session.value.flipped) {
    const hit = GRADES.find((x) => x.key === e.key)
    if (hit) {
      e.preventDefault()
      grade(hit.g)
    } else if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault()
      grade('good')
    }
  }
}

// ---- browse ----
const query = ref('')
const browseTopic = ref<number | 'all'>('all')
const shown = ref(60)
const browsed = computed(() => {
  if (!data.value) return []
  return filterCards(data.value.cards, {
    levels: prefs.value.levels,
    topics: browseTopic.value === 'all' ? [] : [browseTopic.value],
    query: query.value,
  })
})
watch([query, browseTopic, () => prefs.value.levels], () => (shown.value = 60))
function studyBrowsedTopic() {
  if (typeof browseTopic.value === 'number') startStudy(browseTopic.value)
}
function openBrowse(scope: number | 'all') {
  browseTopic.value = scope
  query.value = ''
  view.value = 'browse'
  nextTick(() => window.scrollTo({ top: 0 }))
}
const STATUS_LABEL = { new: 'New', due: 'Due', learning: 'Learning', known: 'Known' } as const

// ---- reset ----
const confirmReset = ref(false)
function resetProgress() {
  if (!confirmReset.value) {
    confirmReset.value = true
    setTimeout(() => (confirmReset.value = false), 4000)
    return
  }
  states.value = {}
  saveStates()
  confirmReset.value = false
}
</script>

<template>
  <div class="flash">
    <!-- ================= overview ================= -->
    <template v-if="view === 'home'">
      <header class="masthead">
        <div class="intro">
          <h1>Flashcards</h1>
          <p>
            Every word and phrase on the official A1–A2 list for the Czech permanent residency exam, with its grammar, an
            example sentence and audio. Cards you know come back less and less often; the ones you miss come back soon.
          </p>
        </div>
        <dl v-if="data" class="you">
          <div>
            <dt>Due today</dt>
            <dd>{{ totals.due }}</dd>
          </div>
          <div>
            <dt>Known</dt>
            <dd>{{ totals.known }}</dd>
          </div>
          <div>
            <dt>Cards</dt>
            <dd>{{ inLevels.length }}</dd>
          </div>
        </dl>
      </header>

      <p v-if="failed" class="problem" role="alert">The flashcards could not be loaded ({{ failed }}). Check your connection and reload the page.</p>
      <p v-else-if="!data" class="loading" role="status">Loading 3,377 cards…</p>

      <template v-if="data">
        <section class="controls" aria-label="Study settings">
          <div class="control">
            <span class="label" id="lvl-label">Level</span>
            <div class="chips" role="group" aria-labelledby="lvl-label">
              <button v-for="l in LEVELS" :key="l" type="button" class="chip" :aria-pressed="prefs.levels.includes(l)" @click="toggleLevel(l)">{{ l }}</button>
            </div>
          </div>
          <div class="control">
            <span class="label" id="dir-label">Show first</span>
            <div class="chips" role="group" aria-labelledby="dir-label">
              <button type="button" class="chip" :aria-pressed="prefs.direction === 'cz-en'" @click="prefs.direction = 'cz-en'">Czech</button>
              <button type="button" class="chip" :aria-pressed="prefs.direction === 'en-cz'" @click="prefs.direction = 'en-cz'">English</button>
            </div>
          </div>
          <label class="control">
            <span class="label">New cards per session</span>
            <select v-model.number="prefs.newPerSession">
              <option v-for="n in [5, 10, 20, 30, 50, 100]" :key="n" :value="n">{{ n }}</option>
            </select>
          </label>
          <label class="control check"><input v-model="prefs.shuffle" type="checkbox" /> Mix the new cards</label>
          <label class="control check"><input v-model="prefs.autoRead" type="checkbox" /> Read Czech aloud</label>
        </section>

        <div class="actions">
          <button type="button" class="primary" @click="startStudy(null)">{{ studyLabel }}</button>
          <button type="button" class="secondary" @click="openBrowse('all')">Browse and search the words</button>
        </div>

        <ol class="board" aria-label="Topics">
          <li v-for="row in byTopic" :key="row.topic.id" class="row" :class="{ empty: !row.cards.length }">
            <div class="name">
              <h2><span class="num">{{ row.topic.id }}</span> {{ row.topic.title }}</h2>
              <p v-if="row.desc">{{ row.desc }}</p>
            </div>
            <p class="count">
              {{ row.cards.length }} cards
              <span v-if="row.counts.due" class="due">{{ row.counts.due }} due</span>
            </p>
            <div class="mastery" :aria-label="`${row.counts.known} of ${row.cards.length} known`">
              <span class="meter"><i :style="{ width: Math.round(row.known * 100) + '%' }" /></span>
              <small>{{ Math.round(row.known * 100) }}% known</small>
            </div>
            <div class="go">
              <button type="button" class="link" :disabled="!row.cards.length" @click="openBrowse(row.index)">Words</button>
              <button type="button" class="primary small" :disabled="!row.cards.length" @click="startStudy(row.index)">Study</button>
            </div>
          </li>
        </ol>

        <section class="downloads" aria-labelledby="dl-title">
          <h2 id="dl-title">Take the cards with you</h2>
          <p>The same cards as files, for Anki, Quizlet or a spreadsheet. Each has the gender or aspect, a translation, an example sentence and a picture idea.</p>
          <ul>
            <li v-for="d in DOWNLOADS" :key="d.file">
              <a :href="withBase(`/downloads/${d.file}`)" download>{{ d.name }}</a>
              <span>{{ d.note }}</span>
            </li>
          </ul>
        </section>

        <p class="fine">
          The cards come from the official word list for the residency exam (Referenční popis, NÚV 2014), plus everyday words
          from the 2025–2026 official preparation materials. See <a :href="withBase('/resources')">Resources</a> for every source,
          the model tests and free books. Progress is saved in this browser.
          <button type="button" class="link danger" @click="resetProgress">{{ confirmReset ? 'Click again to reset' : 'Reset my flashcard progress' }}</button>
        </p>
      </template>
    </template>

    <!-- ================= study ================= -->
    <section v-else-if="view === 'study' && session" ref="studyRoot" class="study" tabindex="-1" aria-label="Flashcard session">
      <div class="bar">
        <button type="button" class="close" aria-label="Back to topics" @click="exitStudy">
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" /></svg>
        </button>
        <span class="meter wide" role="progressbar" :aria-valuenow="progressPct" aria-valuemin="0" aria-valuemax="100"><i :style="{ width: progressPct + '%' }" /></span>
        <span class="left">{{ session.queue.length }} left</span>
      </div>
      <p class="where">{{ session.title }}</p>

      <div v-if="current" class="card" :class="{ flipped: session.flipped }" aria-live="polite">
        <p class="tags">
          <span class="lvl" :class="current.level">{{ current.level }}</span>
          <span>{{ topicName(current) }}</span>
          <span v-if="current.sub">· {{ current.sub }}</span>
          <span v-if="statusOf(states[current.id], today) === 'new'" class="new">new</span>
        </p>

        <div class="face">
          <template v-if="prefs.direction === 'cz-en'">
            <div class="word cz">
              <span>{{ current.cz }}</span>
              <SpeakButton :text="speakableWord(current)" lang="cs" :id="`flash:${current.id}`" label="Hear the word" />
            </div>
          </template>
          <template v-else>
            <div class="word en">{{ current.en }}</div>
          </template>
        </div>

        <div v-if="session.flipped" class="answer">
          <div v-if="prefs.direction === 'cz-en'" class="word en">{{ current.en }}</div>
          <div v-else class="word cz">
            <span>{{ current.cz }}</span>
            <SpeakButton :text="speakableWord(current)" lang="cs" :id="`flash:${current.id}`" label="Hear the word" />
          </div>
          <div v-if="current.czs" class="example">
            <p class="czs">
              <span>{{ current.czs }}</span>
              <SpeakButton :text="current.czs" lang="cs" :id="`flash:s:${current.id}`" label="Hear the sentence" small />
            </p>
            <p class="ens">{{ current.ens }}</p>
          </div>
          <p v-if="current.img" class="img"><span aria-hidden="true">🖼</span> Picture idea: {{ current.img }}</p>
        </div>

        <AudioNotice />

        <div class="buttons">
          <button v-if="!session.flipped" type="button" class="primary reveal" @click="flip">Show answer <kbd>Space</kbd></button>
          <template v-else>
            <button v-for="b in GRADES" :key="b.g" type="button" class="grade" :class="b.g" @click="grade(b.g)">
              <b>{{ b.label }}</b>
              <small>{{ nextLabel(b.g) }}</small>
              <kbd>{{ b.key }}</kbd>
            </button>
          </template>
        </div>
      </div>

      <div v-else class="finished">
        <h2>Done for now</h2>
        <p v-if="session.reviewed">
          You went through {{ session.done }} card{{ session.done === 1 ? '' : 's' }}<template v-if="session.again"> and repeated {{ session.again }} you missed</template>.
          They come back when they are due.
        </p>
        <p v-else>Nothing is due here and there are no new cards left in this selection.</p>
        <div class="actions">
          <button type="button" class="primary" @click="moreCards">Study more</button>
          <button v-if="!session.reviewed" type="button" class="secondary" @click="startStudy(session.scope, true)">Practise these cards anyway</button>
          <button type="button" class="secondary" @click="exitStudy">Back to topics</button>
        </div>
      </div>
      <p class="keys">Keys: <kbd>Space</kbd> shows the answer, <kbd>1</kbd>–<kbd>4</kbd> grade it, <kbd>Esc</kbd> stops.</p>
    </section>

    <!-- ================= browse ================= -->
    <section v-else-if="view === 'browse' && data" class="browse" aria-label="Word list">
      <div class="bar">
        <button type="button" class="close" aria-label="Back to topics" @click="view = 'home'">
          <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true"><path d="M15 5l-7 7 7 7" stroke="currentColor" stroke-width="2.6" fill="none" stroke-linecap="round" stroke-linejoin="round" /></svg>
        </button>
        <h1>Word list</h1>
      </div>
      <div class="filters">
        <input v-model="query" type="search" placeholder="Search Czech or English, accents optional" aria-label="Search the words" />
        <select v-model="browseTopic" aria-label="Topic">
          <option value="all">All topics</option>
          <option v-for="(t, i) in topics" :key="t.id" :value="i">{{ t.id }} {{ t.title }}</option>
        </select>
        <div class="chips" role="group" aria-label="Level">
          <button v-for="l in LEVELS" :key="l" type="button" class="chip" :aria-pressed="prefs.levels.includes(l)" @click="toggleLevel(l)">{{ l }}</button>
        </div>
      </div>
      <p class="found">{{ browsed.length }} {{ browsed.length === 1 ? 'word' : 'words' }}</p>
      <AudioNotice />
      <ul class="words">
        <li v-for="c in browsed.slice(0, shown)" :key="c.id">
          <SpeakButton :text="speakableWord(c)" lang="cs" :id="`list:${c.id}`" label="Hear the word" small />
          <div class="w">
            <p class="pair"><b>{{ c.cz }}</b> <span>{{ c.en }}</span></p>
            <p class="ex"><i>{{ c.czs }}</i> {{ c.ens }}</p>
          </div>
          <span class="lvl" :class="c.level">{{ c.level }}</span>
          <span class="st" :class="statusOf(states[c.id], today)">{{ STATUS_LABEL[statusOf(states[c.id], today)] }}</span>
        </li>
      </ul>
      <button v-if="browsed.length > shown" type="button" class="secondary more" @click="shown += 120">Show more ({{ browsed.length - shown }} left)</button>
      <div v-if="browseTopic !== 'all'" class="actions">
        <button type="button" class="primary" @click="studyBrowsedTopic">Study this topic</button>
      </div>
    </section>
  </div>
</template>

<style scoped>
.flash {
  max-width: 980px;
  margin: 0 auto;
  padding: 40px 24px 80px;
  font-family: var(--cz-ui);
  color: var(--cz-ink);
}
.masthead {
  display: flex;
  justify-content: space-between;
  align-items: flex-end;
  flex-wrap: wrap;
  gap: 20px 40px;
  padding-bottom: 22px;
  border-bottom: 4px solid var(--cz-plate);
}
.intro {
  max-width: 560px;
}
h1 {
  margin: 0 0 8px;
  font: 700 clamp(38px, 6vw, 56px) / 1 var(--cz-ui);
  letter-spacing: -0.01em;
  color: var(--cz-ink);
}
.intro p {
  margin: 0;
  font: 500 19px/1.45 var(--cz-ui);
  color: var(--cz-muted);
}
.you {
  display: flex;
  gap: 26px;
  margin: 0;
}
.you dt {
  color: var(--cz-muted);
  font: 500 15px/1.2 var(--cz-ui);
}
.you dd {
  margin: 2px 0 0;
  font: 700 30px/1.1 var(--cz-ui);
}
.loading,
.problem {
  margin: 24px 0;
  font: 500 18px/1.5 var(--cz-ui);
  color: var(--cz-muted);
}
.problem {
  color: var(--cz-red);
}

/* settings */
.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-end;
  gap: 14px 26px;
  margin: 24px 0 4px;
}
.control {
  display: flex;
  flex-direction: column;
  gap: 6px;
  font: 500 16px/1.2 var(--cz-ui);
}
.control .label {
  color: var(--cz-muted);
  font-size: 15px;
}
.control.check {
  flex-direction: row;
  align-items: center;
  gap: 8px;
  min-height: 40px;
}
.control.check input {
  width: 18px;
  height: 18px;
  accent-color: var(--cz-primary);
}
select,
input[type='search'] {
  min-height: 40px;
  padding: 0 12px;
  border: 2px solid var(--cz-line);
  border-radius: 10px;
  background: var(--cz-card);
  color: var(--cz-ink);
  font: 500 17px/1 var(--cz-ui);
}
select:focus-visible,
input[type='search']:focus-visible {
  outline: none;
  border-color: var(--cz-blue);
}
.chips {
  display: flex;
  gap: 6px;
}
.chip {
  min-height: 40px;
  padding: 0 16px;
  border: 2px solid var(--cz-line);
  border-radius: 10px;
  background: var(--cz-card);
  color: var(--cz-muted);
  font: 700 17px/1 var(--cz-ui);
  cursor: pointer;
}
.chip[aria-pressed='true'] {
  border-color: var(--cz-primary);
  background: var(--cz-blue-soft);
  color: var(--cz-blue);
}

/* buttons */
.actions {
  display: flex;
  flex-wrap: wrap;
  gap: 12px;
  margin: 24px 0 22px;
}
.primary,
.secondary {
  min-height: 50px;
  padding: 0 24px;
  border-radius: 12px;
  border: 2px solid transparent;
  font: 700 19px/1 var(--cz-ui);
  cursor: pointer;
  transition: transform 0.08s, filter 0.12s;
}
.primary {
  background: var(--cz-primary);
  color: #fff;
  border-bottom: 4px solid var(--cz-primary-edge);
}
.primary:hover:not(:disabled) {
  filter: brightness(1.08);
}
.primary:active:not(:disabled) {
  transform: translateY(2px);
  border-bottom-width: 2px;
}
.primary.small {
  min-height: 42px;
  padding: 0 20px;
  font-size: 17px;
}
.primary:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.secondary {
  background: transparent;
  border-color: var(--cz-primary);
  color: var(--cz-blue);
}
.secondary:hover {
  background: var(--cz-blue-soft);
}
.link {
  border: 0;
  background: none;
  padding: 0;
  color: var(--cz-blue);
  font: 600 16px/1.2 var(--cz-ui);
  text-decoration: underline;
  text-underline-offset: 3px;
  cursor: pointer;
}
.link:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}
.link.danger {
  color: var(--cz-red);
}
kbd {
  display: inline-block;
  min-width: 1.6em;
  padding: 1px 5px;
  border: 1.5px solid currentColor;
  border-radius: 5px;
  font: 600 12px/1.3 var(--cz-ui);
  text-align: center;
  opacity: 0.75;
}

/* topic board */
.board {
  margin: 0;
  padding: 0;
  list-style: none;
  border-top: 1.5px solid var(--cz-line);
}
.row {
  display: grid;
  grid-template-columns: minmax(0, 1fr) 120px 130px auto;
  align-items: center;
  gap: 8px 18px;
  padding: 14px 4px;
  border-bottom: 1.5px solid var(--cz-line);
}
.row.empty {
  opacity: 0.5;
}
.name h2 {
  margin: 0;
  padding: 0;
  border: 0;
  font: 700 22px/1.2 var(--cz-ui);
  letter-spacing: 0;
}
.name .num {
  display: inline-block;
  min-width: 2.1em;
  color: var(--cz-muted);
  font-weight: 600;
}
.name p {
  margin: 2px 0 0;
  color: var(--cz-muted);
  font: 500 16px/1.35 var(--cz-ui);
}
.count {
  margin: 0;
  color: var(--cz-muted);
  font: 500 17px/1.3 var(--cz-ui);
}
.count .due {
  display: block;
  color: var(--cz-red);
  font-weight: 700;
}
.mastery {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.mastery small {
  color: var(--cz-muted);
  font: 500 14px/1 var(--cz-ui);
}
.meter {
  display: block;
  width: 110px;
  height: 8px;
  border-radius: 4px;
  background: var(--cz-line);
  overflow: hidden;
}
.meter i {
  display: block;
  height: 100%;
  background: var(--cz-green);
  transition: width 0.4s;
}
.meter.wide {
  flex: 1;
  width: auto;
  height: 12px;
  border-radius: 6px;
}
.meter.wide i {
  background: var(--cz-yellow);
}
.go {
  display: flex;
  align-items: center;
  gap: 16px;
}

.downloads {
  margin: 40px 0 0;
  padding: 22px 24px;
  border: 2px solid var(--cz-line);
  border-radius: 14px;
  background: var(--cz-card);
}
.downloads h2 {
  margin: 0 0 6px;
  padding: 0;
  border: 0;
  font: 700 24px/1.2 var(--cz-ui);
}
.downloads p {
  margin: 0 0 12px;
  color: var(--cz-muted);
  font: 500 17px/1.45 var(--cz-ui);
}
.downloads ul {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
  gap: 10px 20px;
  margin: 0;
  padding: 0;
  list-style: none;
}
.downloads a {
  display: block;
  color: var(--cz-blue);
  font: 700 19px/1.3 var(--cz-ui);
  text-decoration: underline;
  text-underline-offset: 3px;
}
.downloads span {
  color: var(--cz-muted);
  font: 500 15px/1.3 var(--cz-ui);
}
.fine {
  margin: 18px 0 0;
  color: var(--cz-muted);
  font: 500 15px/1.55 var(--cz-ui);
}
.fine a {
  color: var(--cz-blue);
}
.fine .link {
  margin-left: 6px;
  font-size: 15px;
}

/* study */
.study {
  max-width: 720px;
  margin: 0 auto;
  outline: none;
}
.bar {
  display: flex;
  align-items: center;
  gap: 14px;
}
.bar h1 {
  margin: 0;
  font-size: clamp(30px, 5vw, 42px);
}
.close {
  flex: none;
  display: grid;
  place-items: center;
  width: 42px;
  height: 42px;
  border: 0;
  border-radius: 10px;
  background: transparent;
  color: var(--cz-muted);
  cursor: pointer;
}
.close:hover {
  background: var(--cz-blue-soft);
  color: var(--cz-ink);
}
.left {
  flex: none;
  color: var(--cz-muted);
  font: 600 16px/1 var(--cz-ui);
}
.where {
  margin: 10px 0 14px;
  color: var(--cz-muted);
  font: 600 16px/1.2 var(--cz-ui);
}
.card {
  padding: 22px 26px 24px;
  border: 2px solid var(--cz-line);
  border-bottom-width: 5px;
  border-radius: 18px;
  background: var(--cz-card);
}
.tags {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px 8px;
  margin: 0 0 18px;
  color: var(--cz-muted);
  font: 500 15px/1.3 var(--cz-ui);
}
.lvl {
  padding: 1px 8px;
  border-radius: 5px;
  font: 700 14px/1.5 var(--cz-ui);
  background: var(--cz-green-soft);
  color: var(--cz-green);
}
.lvl.A2 {
  background: var(--cz-blue-soft);
  color: var(--cz-blue);
}
.tags .new {
  padding: 1px 8px;
  border-radius: 5px;
  background: var(--cz-yellow-soft);
  color: var(--cz-ink);
  font-weight: 700;
}
.word {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 12px;
  text-align: center;
}
.face .word {
  min-height: 120px;
}
.word.cz {
  font: 700 clamp(28px, 5vw, 40px) / 1.2 var(--cz-serif);
  color: var(--cz-blue);
}
.word.en {
  font: 600 clamp(26px, 4.5vw, 34px) / 1.25 var(--cz-ui);
}
.answer {
  margin-top: 6px;
  padding-top: 20px;
  border-top: 2px dashed var(--cz-line);
}
.example {
  margin: 20px auto 0;
  padding: 12px 16px;
  border-left: 4px solid var(--cz-plate);
  border-radius: 8px;
  background: var(--cz-blue-soft);
}
.example p {
  margin: 0;
}
.czs {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  font: italic 500 21px/1.4 var(--cz-serif);
}
.ens {
  margin-top: 4px !important;
  color: var(--cz-muted);
  font: 500 17px/1.4 var(--cz-ui);
}
.img {
  margin: 14px 0 0;
  color: var(--cz-muted);
  font: 500 15px/1.4 var(--cz-ui);
}
.buttons {
  display: flex;
  flex-wrap: wrap;
  justify-content: center;
  gap: 10px;
  margin-top: 24px;
}
.reveal {
  min-width: 240px;
}
.reveal kbd {
  margin-left: 8px;
}
.grade {
  flex: 1 1 120px;
  display: grid;
  gap: 2px;
  justify-items: center;
  min-height: 68px;
  padding: 8px 10px;
  border: 2px solid var(--cz-line);
  border-bottom-width: 4px;
  border-radius: 12px;
  background: var(--cz-card);
  color: var(--cz-ink);
  font: 500 15px/1.2 var(--cz-ui);
  cursor: pointer;
}
.grade b {
  font-size: 19px;
}
.grade small {
  color: var(--cz-muted);
}
.grade.again {
  border-color: color-mix(in srgb, var(--cz-red) 55%, var(--cz-line));
}
.grade.again b {
  color: var(--cz-red);
}
.grade.good {
  border-color: color-mix(in srgb, var(--cz-green) 55%, var(--cz-line));
}
.grade.good b {
  color: var(--cz-green);
}
.grade.easy b {
  color: var(--cz-blue);
}
.grade:active {
  transform: translateY(2px);
  border-bottom-width: 2px;
}
.finished {
  padding: 26px;
  border: 2px solid var(--cz-line);
  border-radius: 18px;
  background: var(--cz-card);
}
.finished h2 {
  margin: 0 0 8px;
  padding: 0;
  border: 0;
  font: 700 30px/1.2 var(--cz-ui);
}
.finished p {
  margin: 0;
  font: 500 18px/1.5 var(--cz-ui);
  color: var(--cz-muted);
}
.keys {
  margin: 16px 0 0;
  color: var(--cz-muted);
  font: 500 14px/1.6 var(--cz-ui);
  text-align: center;
}

/* browse */
.browse .bar {
  padding-bottom: 14px;
  border-bottom: 4px solid var(--cz-plate);
}
.filters {
  display: flex;
  flex-wrap: wrap;
  gap: 10px;
  margin: 18px 0 8px;
}
.filters input {
  flex: 1 1 280px;
}
.found {
  margin: 6px 0;
  color: var(--cz-muted);
  font: 500 15px/1.3 var(--cz-ui);
}
.words {
  margin: 0;
  padding: 0;
  list-style: none;
  border-top: 1.5px solid var(--cz-line);
}
.words li {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  align-items: center;
  gap: 4px 14px;
  padding: 10px 2px;
  border-bottom: 1.5px solid var(--cz-line);
}
.w p {
  margin: 0;
}
.pair b {
  font: 700 19px/1.3 var(--cz-serif);
  color: var(--cz-blue);
}
.pair span {
  margin-left: 6px;
  font: 500 17px/1.3 var(--cz-ui);
}
.ex {
  color: var(--cz-muted);
  font: 500 15px/1.4 var(--cz-ui);
}
.ex i {
  font-family: var(--cz-serif);
  color: var(--cz-ink);
}
.st {
  min-width: 70px;
  color: var(--cz-muted);
  font: 600 14px/1 var(--cz-ui);
  text-align: right;
}
.st.known {
  color: var(--cz-green);
}
.st.due {
  color: var(--cz-red);
}
.more {
  margin-top: 16px;
}

@media (max-width: 700px) {
  .flash {
    padding: 28px 16px 70px;
  }
  .row {
    grid-template-columns: minmax(0, 1fr) auto;
  }
  .count {
    grid-row: 2;
    grid-column: 1;
  }
  .mastery {
    grid-row: 2;
    grid-column: 2;
    align-items: flex-end;
  }
  .go {
    grid-row: 1;
    grid-column: 2;
  }
  .card {
    padding: 18px 16px 20px;
  }
  .words li {
    grid-template-columns: auto minmax(0, 1fr) auto;
  }
  .st {
    display: none;
  }
}
</style>
