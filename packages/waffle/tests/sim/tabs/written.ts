/**
 * Hardly any draw of these histories comes to what the test is about: something has to happen within a few milliseconds. So nothing is
 * drawn for them. It is written down how long everything takes, and one wait goes through a range, in steps of a millisecond or two. Or
 * something is odd once in each run, and each time it is another message or another turn.
 */
import { type Decisions, SeededDecisions } from "../engine.ts"
import type { TabsInput } from "./acts.ts"
import { type Odd, type Times, WrittenTimes } from "./times.ts"

/** From, and up to and with, in ms, and how many ms there are between two runs, if it is more than one. */
type Range = readonly [from: number, to: number, by?: number]
interface Written {
  readonly times: Times
  /** How long the history waits after these steps, counted from 0. The others wait as they always do. One of them can have a range. */
  readonly waits: Readonly<Record<number, number | Range>>
  readonly odd?: Odd
}
/**
 * The range is for how long a page needs until its disk Worker asks for the sign. The time from the crash to the clear has no room: about
 * 25 ms more, and the files go after the last look at the folder was answered. A sign from the middle of the clear can't tell then.
 */
const AFTER_ITS_LIST: Written = {
  times: { delay: 15, clear: 300, stop: 300 },
  waits: { 2: [60, 280, 5], 3: 160 },
}
/** By the name of the history, or of the fault that it has to find. */
export const written: Readonly<Record<string, Written>> = {
  "compares-only-the-folder": { times: { delay: 15, clear: 300 }, waits: { 0: [60, 105] } },
  "a clear that takes only the files while the disk Worker opens the volume": {
    times: { delay: 15, clear: 300 },
    waits: { 0: [60, 105] },
  },
  "makes-its-file-after-a-look-at-the-sign-alone": AFTER_ITS_LIST,
  "a clear that takes the files after a disk Worker with a new sign has listed the folder":
    AFTER_ITS_LIST,
  "a disk Worker that is ended around the time its page hears of it": {
    times: { delay: 15 },
    waits: { 0: [106, 120, 2] },
  },
  "a new tab that hears late who had the volume as it was opened": {
    times: { install: 700 },
    waits: { 0: 305 },
    odd: { newest: true },
  },
  "closes-the-file-of-a-tab-that-is-seen-again": {
    times: { stop: 2000, work: 400 },
    waits: { 1: [0, 30] },
  },
  "sleeps-on-a-lock-that-came-too-late": { times: { delay: 2 }, waits: { 2: [350, 390] } },
  "waits-for-a-page-that-looks": {
    times: { delay: 15, work: 120, install: 700 },
    waits: { 3: [0, 45] },
  },
  "ends-a-start-with-the-browsers-error": { times: { delay: 2 }, waits: { 0: [10, 50] } },
  "keeps-the-volume-after-its-last-save": {
    times: { work: 120, install: 700 },
    waits: { 1: [130, 170] },
  },
  "takes-the-volume-from-whoever-came-first": {
    times: { delay: 2, stop: 2000 },
    waits: { 4: [0, 160, 4] },
  },
  "takes-the-volume-of-a-worker-that-still-saves": {
    times: { work: 400, suspend: 100 },
    waits: { 2: [2000, 4000, 100] },
  },
  "gives-each-volume-the-same-file-name": {
    times: { work: 400, suspend: 100 },
    waits: { 3: [2000, 4000, 100] },
  },
  "asks-for-a-lock-before-the-folder": { times: { delay: 15 }, waits: { 0: [60, 130] } },
  "tries-on-after-a-clear": { times: { delay: 15 }, waits: { 0: [300, 435, 5] } },
  "begins-to-watch-without-a-look": { times: { work: 120 }, waits: { 0: [10, 50] } },
  "goes-by-an-old-look": {
    times: { delay: 15, stop: 2000 },
    waits: { 0: 160, 1: [1010, 1065] },
  },
  "hidden-tab-goes-on-opening-its-file": { times: { stop: 2000 }, waits: { 4: [290, 330] } },
  "keeps-the-lock-that-it-took": { times: { delay: 2, stop: 2000 }, waits: { 1: [990, 1030] } },
  "waits-only-for-the-turn-of-its-leader": {
    times: { delay: 15, stop: 2000, work: 120 },
    waits: { 0: 320, 1: [925, 980] },
  },
  "leaves-the-volume-with-a-stopped-page": {
    times: { delay: 15, stop: 2000 },
    waits: { 0: 160, 1: [925, 980] },
  },
  "looks-at-the-volume-by-asking-for-it": {
    times: { delay: 15 },
    waits: {},
    odd: { newest: true },
  },
  "lists-the-folder-without-one-more-look": {
    times: { delay: 2 },
    waits: { 0: [20, 28, 2] },
    odd: { late: 15 },
  },
  "takes-a-lock-without-saying-so": {
    times: { delay: 0.1, stop: 2000, work: 400 },
    waits: { 0: 35, 1: 1993 },
    odd: { late: 15 },
  },
  "does-not-notice-that-its-volume-was-taken": {
    times: { delay: 0.1, stop: 2000, work: 400 },
    waits: { 0: 35, 1: 1993 },
    odd: { late: 15 },
  },
  "a tab that is stopped when its disk Worker is just done with a save": {
    times: { work: 400 },
    waits: { 0: [470, 515] },
  },
  "a clear while the disk Worker of a crashed page opens the volume": {
    times: { delay: 15, stop: 300 },
    waits: { 0: [280, 435, 5] },
  },
  "a second clear before a tab can say that the first one has broken the files": {
    times: { delay: 15, stop: 300 },
    waits: { 0: [280, 435, 5] },
  },
  "a question from before a clear that is answered only after a new tab has made its file": {
    times: { delay: 15 },
    waits: { 0: [90, 300, 5] },
  },
}

/** One run of a history. */
interface Play {
  readonly input: TabsInput
  readonly decisions: Decisions
}
/**
 * What a history leaves open is drawn so many times. Of those that have to find a fault, each does in at least nine of these draws. The
 * others only have to go well: where one of them is rare, it has written times under the name of its fault.
 */
const DRAWS = 40
/** All runs of a history, by its name or that of the fault that it has to find. */
export function* playsOf(name: string, input: TabsInput): Generator<Play> {
  const how = written[name]
  if (how) return yield* writtenPlays(input, how)
  for (let draw = 0; draw < DRAWS; draw++)
    yield { input, decisions: new SeededDecisions(BigInt(draw)) }
}
/** What is written down, once for each wait of the range, and there once for each message or turn that can be the odd one. */
function* writtenPlays(input: TabsInput, { times, waits, odd }: Written): Generator<Play> {
  const range = Object.values(waits).find((wait) => typeof wait !== "number")
  if (!range && !odd) throw new Error("a written history has a range or something odd")
  const [from, to, by = 1] = range ?? [0, 0]
  for (let ms = from; ms <= to; ms += by) {
    const steps = input.steps.map((step, at) => {
      const wait = waits[at] ?? step.waitMs
      return { ...step, waitMs: typeof wait === "number" ? wait : ms }
    })
    const waiting = { ...input, steps }
    if (odd) yield* eachOdd(waiting, times, odd)
    else yield { input: waiting, decisions: new WrittenTimes(times) }
  }
}
/** Until a run has no such message or turn any more. */
function* eachOdd(input: TabsInput, times: Times, odd: Odd): Generator<Play> {
  for (let at = 0; ; at++) {
    const decisions = new WrittenTimes(times, odd, at)
    yield { input, decisions }
    if (decisions.chances <= at) return
  }
}
