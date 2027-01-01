/** Short plays for two actors. Each writes down what it saw. */
import type { Context, Subject, Watching } from "../../threads/subject.ts"
import { forms, past } from "./forms.ts"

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
  GONE_WITH_AN_ERROR: "gone with an error",
  COPIES: "copies",
  HALF_COPY: "half a copy",
  CUT_IN_A_COPY: "cut off in a copy",
  COPY_OF: "a copy of one value",
  TOO_FAR: "a copy that goes too far",
  FRACTIONS: "fractions",
  STORED: "stored",
  HEARD: "heard",
  QUEUES: "queues",
  OLDEST: "oldest",
  NO_TIME: "no time",
  ADD: "add",
  LOOK_TWICE: "look twice",
  DOOM: "doom",
  CHANCE: "chance",
  QUIET: "quiet",
  SETUP: "setup",
  CUT_OFF: "cut off",
  TIDIES_UP: "tidies up",
  TIDIES_NOTHING: "tidies nothing",
  ENDS_IN_A_TIMER: "ends in a timer",
  ENDS_IN_A_PROMISE: "ends in a promise",
  SLEEPS_AT_ITS_END: "sleeps at its end",
  LOST_PROMISE: "lost promise",
  OTHER_FAILS: "the other one fails",
  ENDS_UNHEARD: "ends unheard",
} as const
/** Tasks of one kind come in the order in which they were asked for, or in that of their times. */
export const Queue = { SAME_DELAY: 0, LATE: 1, CHANNEL: 2, WORD: 3 } as const
/** How often two actors do something at the same time. */
export const TIMES = 10
/** What the `Watch` hears. No scene notes numbers below zero itself. */
export const Heard = {
  CHANGED: -101,
  STORED: -102,
  LOADED: -103,
  READ: -107,
  STAYS_AWAKE: -104,
  SLEEPS: -105,
  WAKES: -106,
} as const
export type Scene = (typeof Scene)[keyof typeof Scene]
/**
 * Where an error can come up that nobody waits for. For one that rejects a promise there are `LOST_PROMISE` and a planted defect of
 * `gate`, because under `bun test`, Bun ends a thread at the first of those.
 */
export const Place = {
  TIMER: "a timer",
  MESSAGE: "a message",
  CHANNEL: "a channel",
  MICROTASK: "a microtask",
  REPORT: "a report",
} as const
export type Place = (typeof Place)[keyof typeof Place]
export interface ScenePlan {
  readonly scene: Scene
  readonly place?: Place
  /** What `COPY_OF` copies. */
  readonly value?: number
  /** So many accesses the second one may still make after its end in `ENDS_UNHEARD`. */
  readonly goesOn?: number
}
type Play = (context: Context<ScenePlan>, words: Int32Array) => void | Promise<void>

/** Longer than any of these scenes takes otherwise. */
const LONG_MS = 1000
const SIZE = 64
/** The watch tells of the words before this one, but not of word 0. The others may change more often than there is room for notes. */
const UNTOLD = 8
/** Words of a copy that somebody may find half done. */
const LONG = 32
const longPart = (words: Int32Array): Int32Array => words.subarray(UNTOLD, UNTOLD + LONG)
/** Plain accesses to this word are no steps. */
const QUIET = SIZE - 1
const later = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function changeAfterAWhile(words: Int32Array, isTold: boolean): void {
  // Until the other one sleeps.
  for (let i = 0; i < SIZE; i++) Atomics.load(words, 1)
  Atomics.store(words, 0, 1)
  if (isTold) Atomics.notify(words, 0)
}
function addPlainly(words: Int32Array): void {
  for (let i = 0; i < TIMES; i++) words[0]! += 1
}
function isRefused(use: () => unknown): boolean {
  try {
    use()
    return false
  } catch {
    return true
  }
}

/** Nobody waits for this promise, so nobody handles the error that ends it. */
async function addUnheard(words: Int32Array): Promise<void> {
  for (;;) {
    Atomics.add(words, 0, 1)
    await Promise.resolve()
  }
}

/** What it has worked, how much of that when it was cut off, and accesses for tidying up. */
const [WORK, AT_END, TIDIED, NEVER_CHANGES] = [0, 1, 2, 3] as const
/** Its end finds it at an access, or asleep. */
function work(words: Int32Array): void {
  if (Atomics.add(words, WORK, 1) === TIMES) Atomics.wait(words, NEVER_CHANGES, 0)
}
/** The first actor looks when the other one is gone, and once more after a while. */
async function endsSecond(
  { note, terminate, gone }: Context<ScenePlan>,
  words: Int32Array,
): Promise<void> {
  terminate(1, TIMES)
  await gone(1)
  const [worked, tidied] = [words[WORK]!, words[TIDIED]!]
  await later(LONG_MS)
  note(Number(words[WORK] === worked && words[TIDIED] === tidied), tidied)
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
  [Place.REPORT](_context, fail) {
    try {
      fail()
    } catch (error) {
      reportError(error)
    }
  },
}

/** Places that count from the end, and others that lie past it. */
const atTheEnds: readonly ((words: Int32Array) => unknown)[] = [
  (words) => words.fill(5, -3, -1),
  (words) => words.copyWithin(-2, 1),
  (words) => words.copyWithin(2, -3, 20),
  (words) => words.fill(6, 6, 2),
  (words) => words.fill(7, -20, 2),
  // A browser reads all of it before it writes, although the two have most of it in common.
  (words) => words.subarray(2, 8).set(words.subarray(0, 6)),
  (words) => words.subarray(0, 6).set(words.subarray(2, 8)),
]
/** Neither has room for these. */
const tooFar: readonly ((words: Int32Array) => unknown)[] = [
  (words) => words.set([1, 2], words.length - 1),
  (words) => words.set(Int32Array.of(1, 2), words.length - 1),
  (words) => words.set([], words.length + 1),
  (words) => words.set([1], -1),
  (words) => new Int32Array(2).set(words.subarray(0, 3)),
]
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
    const [shared, plain] = [words.subarray(0, 8), all]
    for (const change of atTheEnds) {
      change(shared)
      change(plain)
      const [seen, right] = [shared.slice(-20, 20), plain.slice(-20, 20)]
      note(Number(seen.length === 8 && seen.every((word, i) => word === right[i])))
    }
  },
  async [Scene.GONE_WITH_AN_ERROR]({ terminate, gone }) {
    terminate(1)
    await gone(1)
  },
  async [Scene.HALF_COPY]({ note, terminate, gone }, words) {
    const seen = longPart(words).slice()
    note(0, Number(new Set(seen).size > 1))
    terminate(1)
    await gone(1)
    note(1, Number(new Set(longPart(words).slice()).size > 1))
  },
  [Scene.CUT_IN_A_COPY]({ note, cutOff, wasCutOff }, words) {
    cutOff(1)
    try {
      longPart(words).fill(1)
      note(0)
      Atomics.load(words, 0)
    } catch (error) {
      note(1, Number(wasCutOff(error)))
    }
    note(2, new Set(longPart(words).slice()).size)
  },
  [Scene.COPY_OF]({ plan }, words) {
    words.set([1, 2, plan.value!], 1)
    words.slice(1, 4)
  },
  [Scene.TOO_FAR]({ note }, words) {
    for (const copy of tooFar) note(Number(isRefused(() => copy(words))))
    note(Math.max(...words.slice()))
  },
  [Scene.FRACTIONS]({ note }, words) {
    const numbers = [0.5, 2 ** 40]
    const shared = new Float64Array(words.buffer, 0, numbers.length)
    shared.set(numbers)
    for (const [i, number] of shared.slice().entries()) note(Number(number === numbers[i]))
  },
  [Scene.HEARD](_context, words) {
    Atomics.load(words, 4)
    void words[4]
    void new Uint8Array(words.buffer)[16]
    Atomics.wait(words, 4, 1)
    Atomics.wait(words, 4, 0, 2)
    Atomics.notify(words, 4)
  },
  [Scene.STORED](_context, words) {
    words[1] = 7
    words[1] = 7
    words[1]! += 1
    Atomics.store(words, 2, 5)
    words.set([6], 1)
    words.fill(6, 0, 3)
    words.copyWithin(4, 2, 4)
    new Uint8Array(words.buffer).fill(1)
  },
  async [Scene.QUEUES]({ note }, words) {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = ({ data }) => note(Queue.CHANNEL, data as number)
    for (const i of [0, 1, 2]) {
      setTimeout(note, 20, Queue.SAME_DELAY, i)
      void Promise.resolve(Atomics.waitAsync(words, 0, 0).value).then(() => note(Queue.WORD, i))
      port2.postMessage(i)
    }
    // All of these are over when the long task ends.
    for (const i of [2, 0, 1]) setTimeout(note, i + 1, Queue.LATE, i)
    Atomics.wait(words, 1, 0, 10)
    Atomics.notify(words, 0)
    await later(LONG_MS)
  },
  async [Scene.OLDEST]({ note }, words) {
    for (const i of [0, 1])
      void Promise.resolve(Atomics.waitAsync(words, 0, 0).value).then(() => note(i))
    Atomics.notify(words, 0, 1)
    await later(1)
  },
  [Scene.NO_TIME]({ note }, words) {
    const { async, value } = Atomics.waitAsync(words, 0, 0, 0)
    note(Number(!async && value === "timed-out"))
  },
  async [Scene.ADD]({ note, receive }, words) {
    const isDone = new Promise<void>((resolve) => receive(() => resolve()))
    addPlainly(words)
    await isDone
    note(words[0]!)
  },
  [Scene.LOOK_TWICE]({ note }, words) {
    for (let i = 0; i < TIMES; i++) {
      const before = words[0]!
      note(Number(before !== words[0]!))
    }
  },
  async [Scene.DOOM]({ note, doom, gone }, words) {
    doom(1, TIMES)
    await gone(1)
    note(Atomics.load(words, 0))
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
  [Scene.SLEEPS_AT_ITS_END]: ({ gone, note }) => gone(1).then(() => note(2, performance.now())),
  async [Scene.LOST_PROMISE]() {
    void Promise.reject(new Error("lost in a promise"))
    await later(LONG_MS)
  },
  [Scene.OTHER_FAILS]: (_context, words) => void addUnheard(words),
  async [Scene.ENDS_UNHEARD]({ plan, note, terminate, gone }) {
    terminate(1, plan.goesOn)
    await gone(1)
    note(1)
  },
  [Scene.TIDIES_UP]: endsSecond,
  [Scene.TIDIES_NOTHING]: endsSecond,
  [Scene.ENDS_IN_A_TIMER]: endsSecond,
  [Scene.ENDS_IN_A_PROMISE]: endsSecond,
  [Scene.CUT_OFF]({ note, cutOff, wasCutOff }, words) {
    const add = (steps: number): void => {
      cutOff(steps)
      try {
        for (let i = 0; i < TIMES; i++) Atomics.add(words, 0, 1)
      } catch (error) {
        note(Number(wasCutOff(error)), words[0]!)
      }
    }
    add(3)
    add(0)
    cutOff(1)
    cutOff(Infinity)
    addPlainly(words)
    note(2, words[0]!)
  },
}
/** It works until its end throws, and then tidies up for longer than it may. */
function tidiesUp({ note, wasEnded, wasCutOff }: Context<ScenePlan>, words: Int32Array): never {
  try {
    for (;;) work(words)
  } catch (error) {
    note(Number(wasEnded(error) && wasCutOff(error)))
    words[AT_END] = words[WORK]!
    for (;;) Atomics.add(words, TIDIED, 1)
  }
}
/** Nobody wakes it, whether its end finds it at work or asleep. */
function sleepsAtItsEnd({ note }: Context<ScenePlan>, words: Int32Array): void {
  try {
    for (;;) work(words)
  } catch {
    note(0)
    Atomics.wait(words, NEVER_CHANGES, 0)
    note(1)
  }
}
const second: Partial<Record<Scene, Play>> = {
  [Scene.SLEEPS_AT_ITS_END]: sleepsAtItsEnd,
  [Scene.TIDIES_UP]: tidiesUp,
  [Scene.TIDIES_NOTHING](_context, words) {
    for (;;) work(words)
  },
  async [Scene.ENDS_IN_A_TIMER](_context, words) {
    setTimeout(() => {
      for (;;) work(words)
    })
    await later(LONG_MS)
  },
  async [Scene.ENDS_IN_A_PROMISE](_context, words) {
    await later(1)
    for (;;) work(words)
  },
  async [Scene.MESSAGES]({ post }) {
    for (const data of [1, 2, 3]) post(0, data)
  },
  [Scene.LOST_ERROR]: ({ post }) => post(0, 1),
  [Scene.OTHER_FAILS](_context, words) {
    for (let i = 0; i < TIMES; i++) Atomics.load(words, 0)
    throw new Error("the second one fails")
  },
  [Scene.ENDS_UNHEARD]: (_context, words) => void addUnheard(words),
  // Its event loop never has a turn.
  [Scene.GONE_WITH_AN_ERROR](_context, words) {
    reportError(new Error("reported before the end"))
    for (;;) Atomics.add(words, 0, 1)
  },
  [Scene.TERMINATE](_context, words) {
    for (;;) Atomics.add(words, 0, 1)
  },
  [Scene.ADD]({ post }, words) {
    addPlainly(words)
    post(0, 0)
  },
  [Scene.LOOK_TWICE](_context, words) {
    for (let i = 0; i < TIMES; i++) Atomics.add(words, 0, 1)
  },
  [Scene.DOOM](_context, words) {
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
      longPart(words).fill(value)
      Atomics.load(words, 0)
    }
  },
  [Scene.PAGE]: (_context, words) => changeAfterAWhile(words, true),
  [Scene.SILENT_CHANGE]: (_context, words) => changeAfterAWhile(words, false),
  [Scene.TOLD_CHANGE]: (_context, words) => changeAfterAWhile(words, true),
}

function tell(note: Watching["note"], what: number, address: number, a?: number, b?: number): void {
  if (address > 0 && address < UNTOLD) note(what, address, a, b)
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
    changed: (address, old, now) => tell(note, Heard.CHANGED, address, old, now),
    stored: (address, old, now) => tell(note, Heard.STORED, address, old, now),
    loaded: (address, value) => tell(note, Heard.LOADED, address, value),
    read: (address, value) => tell(note, Heard.READ, address, value),
    staysAwake: (address) => tell(note, Heard.STAYS_AWAKE, address),
    sleeps: (address, ms) => tell(note, Heard.SLEEPS, address, ms),
    wakes: (address, actors) => tell(note, Heard.WAKES, address, actors.length),
  }),
  isQuiet: (_memory, address) => address === QUIET,
}
