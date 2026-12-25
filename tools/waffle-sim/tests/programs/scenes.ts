/** Short plays for two actors. Each writes down what it saw. */
import type { Context, Subject } from "../../threads/subject.ts"

export const Scene = {
  TIME_LIMIT: "time limit",
  EVENTS: "events",
  MESSAGES: "messages",
  TERMINATE: "terminate",
  PAGE: "page",
  SILENT_CHANGE: "silent change",
  TOLD_CHANGE: "told change",
  FORMS: "forms",
  REFUSED: "refused",
  LOST_ERROR: "lost error",
  COPIES: "copies",
  HALF_COPY: "half a copy",
  STORED: "stored",
  CHANCE: "chance",
  QUIET: "quiet",
  SETUP: "setup",
} as const
/** What the `Watch` notes. */
export const STORED = 100
export type Scene = (typeof Scene)[keyof typeof Scene]
/** Where an error can come up that nobody waits for. */
export const Place = {
  TIMER: "a timer",
  MESSAGE: "a message",
  CHANNEL: "a channel",
  MICROTASK: "a microtask",
  AFTER_AN_END: "what follows the end of another actor",
} as const
export type Place = (typeof Place)[keyof typeof Place]
export interface ScenePlan {
  readonly scene: Scene
  readonly place?: Place
}
type Play = (context: Context<ScenePlan>, words: Int32Array) => void | Promise<void>

/** Longer than any of these scenes takes otherwise. */
const LONG_MS = 1000
const SIZE = 64
/** Words of a copy that somebody may find half done. */
const LONG = 32
/** Plain accesses to this word are no steps. */
const QUIET = SIZE - 1
/** Each of the forms touches this word once. */
export const TOUCHED = 5
const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function changeAfterAWhile(words: Int32Array, isTold: boolean): void {
  // Until the other one sleeps.
  for (let i = 0; i < SIZE; i++) Atomics.load(words, 1)
  Atomics.store(words, 0, 1)
  if (isTold) Atomics.notify(words, 0)
}
interface Holder {
  readonly words?: Int32Array
  readonly read?: number
  readonly write?: () => void
}
export const forms: readonly ((words: Int32Array, holder: Holder) => unknown)[] = [
  (words) => words[TOUCHED],
  (words) => (words[TOUCHED] = 1),
  (_, holder) => holder.words?.[TOUCHED],
  (words, holder) => {
    const { read = words[TOUCHED] } = holder
    return read
  },
  (words, holder) => {
    const { write = () => void (words[TOUCHED] = 2) } = holder
    write()
  },
]
function past(words: Int32Array): readonly (() => unknown)[] {
  const shared = words.buffer
  return [
    () => new Int32Array(words),
    () => new DataView(shared),
    () => Array.from(words),
    () => words.indexOf(1),
    () => words.subarray(1).at(0),
    () => shared.slice(0),
    () => JSON.stringify({ words }),
    () => new TextDecoder().decode(words),
    () => Object.values(words),
    () => Object.entries(words),
    () => Object.assign({}, words),
    () => Reflect.get(words, 1),
    () => Reflect.set(words, 1, 1),
    () => Reflect.apply(Math.max, undefined, words),
  ]
}
function isRefused(use: () => unknown): boolean {
  try {
    use()
    return false
  } catch {
    return true
  }
}

const errors: Readonly<Record<Place, (context: Context<ScenePlan>, fail: () => never) => void>> = {
  [Place.TIMER]: (_context, fail) => void setTimeout(fail, 1),
  [Place.MESSAGE]: ({ receive }, fail) => receive(fail),
  [Place.CHANNEL](_context, fail) {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = fail
    port2.postMessage(1)
  },
  [Place.MICROTASK]: (_context, fail) => queueMicrotask(fail),
  [Place.AFTER_AN_END]({ terminate, gone }, fail) {
    terminate(1)
    void gone(1).then(fail)
  },
}

const first: Readonly<Record<Scene, Play>> = {
  [Scene.TIME_LIMIT]({ note }, words) {
    note(Number(Atomics.wait(words, 0, 0, LONG_MS) === "timed-out"), performance.now())
  },
  async [Scene.EVENTS]({ note }) {
    setTimeout(note, 5, 5)
    setTimeout(note, 2, 2)
    const canceled = setTimeout(note, 3, 3)
    clearTimeout(canceled)
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = ({ data }) => note(data as number)
    port2.postMessage(1)
    queueMicrotask(() => note(0))
    await later(10)
  },
  async [Scene.MESSAGES]({ note, receive }) {
    let last = 0
    receive((from, data) => note(from, (last = data as number)))
    while (last < 3) await later(1)
  },
  async [Scene.TERMINATE]({ note, terminate, gone }, words) {
    terminate(1)
    await gone(1)
    const atItsEnd = Atomics.load(words, 0)
    await later(LONG_MS)
    note(Number(Atomics.load(words, 0) === atItsEnd))
  },
  async [Scene.PAGE]({ note, beMainThread }, words) {
    beMainThread()
    note(Number(isRefused(() => Atomics.wait(words, 0, 0, 0))))
    const { value } = Atomics.waitAsync(words, 0, 0)
    note(Number((await value) === "ok"))
  },
  [Scene.SILENT_CHANGE]({ note }, words) {
    note(Number(Atomics.wait(words, 0, 0, LONG_MS) === "timed-out"))
  },
  [Scene.TOLD_CHANGE]({ note }, words) {
    note(Number(Atomics.wait(words, 0, 0, LONG_MS) === "timed-out"))
  },
  [Scene.FORMS](_context, words) {
    for (const use of forms) use(words, { words })
  },
  async [Scene.LOST_ERROR](context) {
    const { place } = context.plan
    if (place === undefined) return
    errors[place](context, () => {
      throw new Error(`lost in ${place}`)
    })
    await later(LONG_MS)
  },
  [Scene.REFUSED]({ note }, words) {
    for (const use of past(words)) note(Number(isRefused(use)))
  },
  [Scene.COPIES]({ note }, words) {
    const own = Int32Array.of(1, 2, 3, 4)
    words.set(own, 1)
    words.copyWithin(3, 1, 5)
    words.set([9])
    words.subarray(1, 3).fill(8)
    const all = new Int32Array(8)
    all.set(words.subarray(0, 8))
    for (const word of all) note(word)
    for (const word of words.slice(3, 5)) note(word)
  },
  async [Scene.HALF_COPY]({ note, terminate, gone }, words) {
    const seen = words.slice(0, LONG)
    note(0, Number(new Set(seen).size > 1))
    terminate(1)
    await gone(1)
    note(1, Number(new Set(words.slice(0, LONG)).size > 1))
  },
  [Scene.STORED](_context, words) {
    words[1] = 7
    words[1] = 7
    words[1]! += 1
    Atomics.store(words, 2, 5)
    words.set([6], 1)
  },
  [Scene.CHANCE]({ note }) {
    note(Math.floor(Math.random() * 2 ** 30), Date.now() / LONG_MS)
  },
  async [Scene.QUIET]({ note, terminate, gone }, words) {
    while (Atomics.load(words, 0) === 0) await later(1)
    terminate(1)
    await gone(1)
    note(words[QUIET]! - 2 * Atomics.load(words, 0))
  },
  [Scene.SETUP]({ note }, words) {
    note(Atomics.load(words, 0))
  },
}
const second: Partial<Record<Scene, Play>> = {
  async [Scene.MESSAGES]({ post }) {
    for (const data of [1, 2, 3]) post(0, data)
  },
  [Scene.LOST_ERROR]: ({ post }) => post(0, 1),
  [Scene.TERMINATE](_context, words) {
    for (;;) Atomics.add(words, 0, 1)
  },
  // It ends at an atomic step, so after the quiet one before that, and before the one that comes then.
  [Scene.QUIET](_context, words) {
    for (;;) {
      words[QUIET]! += 1
      try {
        Atomics.add(words, 0, 1)
      } finally {
        words[QUIET]! += 1
      }
    }
  },
  [Scene.HALF_COPY](_context, words) {
    for (let value = 1; ; value++) {
      words.fill(value, 0, LONG)
      Atomics.load(words, 0)
    }
  },
  [Scene.PAGE]: (_context, words) => changeAfterAWhile(words, true),
  [Scene.SILENT_CHANGE]: (_context, words) => changeAfterAWhile(words, false),
  [Scene.TOLD_CHANGE]: (_context, words) => changeAfterAWhile(words, true),
}

export const subject: Subject<ScenePlan> = {
  sizes: [SIZE * Int32Array.BYTES_PER_ELEMENT],
  setUp([memory], { scene }) {
    if (scene !== Scene.SETUP) return
    new Int32Array(memory!)[0] = Math.random() * 2 ** 30 + Date.now() + performance.now()
  },
  act(context) {
    const plays = context.me === 0 ? first : second
    return plays[context.plan.scene]?.(context, new Int32Array(context.memories[0]!))
  },
  check() {},
  watch: ({ note }) => ({
    changed() {},
    stored: (address, old, now) => note(STORED, address, old, now),
    sleeps() {},
    wakes() {},
  }),
  isQuiet: (_memory, address) => address === QUIET,
}
