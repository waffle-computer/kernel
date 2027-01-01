/** Runs cases: the threads of the actors, the memory under test, and what came out of each run. */
import { errorCause } from "../errors.ts"
import type { ProgramGlobals } from "../program.ts"
import { withoutFramesNow } from "../stacks.ts"
import type { ActorSetup, SharedCase } from "./actor.ts"
import { type Asides, resetRow } from "./baton.ts"
import { type Code, loadCode, outsiderOf } from "./code.ts"
import {
  A,
  ACTORS_AT,
  below,
  C,
  CHANGE_POINTS,
  controlMemory,
  draw,
  End,
  MAX_ACTORS,
  MAX_TRACED,
  NOTE_WORDS,
  NOTES_AT,
  PAUSE_WORDS,
  PAUSES_AT,
  POINTS_AT,
  Policy,
  readText,
  Status,
  SWITCH_WORDS,
  SWITCHES_AT,
  T,
  TRACE_AT,
  TRACE_WORDS,
  Turn,
  writeText,
} from "./control.ts"
import { rest } from "./rest.ts"
import type { Finished, Note, Subject, WasmAlone } from "./subject.ts"
import { aloneOf, type WasmParts } from "./wasm.ts"

/** Before which access of its own an actor gives the turn to another one. */
export type Switch = readonly [actor: number, step: number, to: number]
/** Before which access an actor stands still, and for how many milliseconds. */
export type Pause = readonly [actor: number, step: number, ms: number]
export type Schedule =
  /** Another actor may go on before every plain and every atomic access, with these chances from 0 to 1. */
  | { readonly policy: Policy.RANDOM; readonly plain: number; readonly atomic: number }
  /** A strict order, and the accesses of all before which the running actor becomes the last. */
  | { readonly policy: Policy.PRIORITY; readonly points: readonly number[] }
  | { readonly policy: Policy.SCRIPT; readonly first: number; readonly switches: readonly Switch[] }
/** All that decides a run, apart from the code. */
export interface Case<Plan = unknown> {
  /** Feeds every choice that the rest leaves open. */
  readonly seed: number
  readonly plan: Plan
  readonly actors: number
  /** What the program finds under the names that the suite brings along. */
  readonly globals: ProgramGlobals
  readonly schedule: Schedule
  /** Each stops one actor for good before one of its accesses. With `goesOn` its code may tidy up, as in `Context.terminate`. */
  readonly deaths: readonly (readonly [actor: number, step: number, goesOn?: number])[]
  readonly pauses: readonly Pause[]
  /** More of them, at random. */
  readonly asides?: Asides | undefined
  /** How long one access takes. A longer one brings time limits and work closer together. */
  readonly stepMs?: number | undefined
  /** So many accesses at the most. */
  readonly limit: number
}
export interface Outcome<Plan = unknown> extends Finished<Plan> {
  readonly end: End
  /** The error that ended the run, or how the actors stood when it ended without one. */
  readonly message: string
  readonly steps: number
  /** Who had the first turn, and every change of actors that a script would have to name. */
  readonly first: number
  readonly switches: readonly Switch[]
  /** All that happened, planned or at random. */
  readonly pauses: readonly Pause[]
  /** Over every access in order: who, what, where and which value. */
  readonly hash: string
  readonly clock: number
}
export interface Access {
  readonly actor: number
  readonly op: number
  /** The number of the memory, from 0, and the word in it. */
  readonly memory: number
  readonly address: number
  readonly value: number
  /** Which one of all accesses this was. */
  readonly step: number
  /** Which one of the actor's own, as scripts, deaths and pauses count them. */
  readonly own: number
}
/** Only real time tells that a thread is gone that could not say so. */
const HANG_MS = 30_000
const FAIR = 2 ** 32 - 1
const MICROSECONDS = 1000

/** As `Baton.note` writes it. */
type NoteRow = readonly [number, number, number, number, number, number, number]
const rowOf = (actor: number): number => ACTORS_AT + actor * A.WORDS
const upTo = (count: number): readonly number[] => Array.from({ length: count }, (_, i) => i)

export class Lab<Plan> {
  private readonly control = controlMemory()
  private readonly words = new Int32Array(this.control.words)
  private readonly times = new Float64Array(this.control.times)
  private readonly threads: Worker[] = []
  private readonly memories: readonly SharedArrayBuffer[]
  private number = 0
  /** Code in WebAssembly with the first of the memories, for the setup and the checks. */
  readonly alone: WasmAlone | undefined
  /** What every thread gets. */
  private readonly setup: Omit<ActorSetup, "me" | "after">
  private constructor(
    readonly subject: Subject<Plan>,
    { code, added }: Pick<ActorSetup, "code" | "added">,
    wasm: WasmParts | undefined,
  ) {
    this.alone = wasm && aloneOf(wasm)
    const memory = this.alone?.memory
    const first = memory?.buffer as SharedArrayBuffer | undefined
    this.memories = subject.sizes.map((size, i) =>
      i === 0 && first ? first : new SharedArrayBuffer(size),
    )
    const { control, memories } = this
    const shared = memory && wasm && { memory, codes: wasm.codes, numbers: wasm.numbers }
    this.setup = { control, memories, code, added, wasm: shared }
  }

  static async open<Plan>(
    { text }: Code,
    actors: number,
    added: readonly string[] = [],
    wasm?: WasmParts,
  ): Promise<Lab<Plan>> {
    if (actors > MAX_ACTORS) throw new Error(`at most ${MAX_ACTORS} actors, and not ${actors}`)
    const loaded = await loadCode(text)
    const subject = withoutFramesNow(() => outsiderOf(loaded, added)) as Subject<Plan>
    const lab = new Lab(subject, { code: text, added }, wasm)
    await Promise.all(upTo(actors).map((me) => lab.startThread(me)))
    return lab
  }
  private startThread(me: number): Promise<void> {
    const setup: ActorSetup = { ...this.setup, me, after: this.number }
    const thread = new Worker(new URL("./actor.ts", import.meta.url).href)
    this.threads[me] = thread
    return new Promise((resolve, reject) => {
      thread.onmessage = () => resolve()
      thread.onerror = (event) => reject(new Error(event.message))
      thread.postMessage(setup)
    })
  }
  close(): void {
    for (const thread of this.threads) thread.terminate()
  }

  /** The error of a setup that breaks down, as a call of the code under test may in it. */
  private setUp(plan: Plan): string | undefined {
    try {
      withoutFramesNow(() => this.subject.setUp?.(this.memories, plan, this.alone))
      return undefined
    } catch (error) {
      return errorCause(error)
    }
  }
  /** With `keep`, `accesses` has the last ones of this run. */
  run(one: Case<Plan>, keep = false): Outcome<Plan> {
    const { words, times, control, memories } = this
    if (one.actors > this.threads.length)
      throw new Error(`${one.actors} actors, and only ${this.threads.length} threads`)
    for (const memory of memories) new Uint8Array(memory).fill(0)
    const error = this.setUp(one.plan)
    // The number of the run stays, or the threads would take the next one for an old one.
    words.fill(0, C.PARKED, SWITCHES_AT)
    times.fill(0)
    const first = this.prepare(one)
    if (error !== undefined) {
      // Nobody has a turn in such a run.
      words[C.END] = End.THREW
      writeText(words, C.MESSAGE, control.message, error)
      return this.outcome(one, first)
    }
    words[C.KEEP] = Number(keep)
    const { plan, globals, pauses, asides, stepMs, schedule } = one
    const script = schedule.policy === Policy.SCRIPT ? schedule.switches : []
    const shared: SharedCase = { plan, globals, script, pauses, asides, stepMs }
    writeText(words, C.CASE, control.case, JSON.stringify(shared))
    Atomics.store(words, C.RUN, ++this.number)
    Atomics.notify(words, C.RUN)
    this.await(C.READY, one.actors)
    this.give(first)
    this.await(C.PARKED, this.threads.length)
    this.replaceLost()
    return this.outcome(one, first)
  }
  /** The next run waits for these as for all others, until they are ready. */
  private replaceLost(): void {
    for (const me of this.threads.keys())
      if (this.words[rowOf(me) + A.LOST] !== 0) void this.startThread(me)
  }
  /** Sets the rows of all actors, and answers who has the first turn. */
  private prepare({ seed, actors, schedule, deaths, limit }: Case<Plan>): number {
    const { words, times } = this
    words[C.LIMIT] = limit
    words[C.ACTORS] = words[C.UNFINISHED] = actors
    words[C.POLICY] = schedule.policy
    words[C.SCHEDULE] = Math.imul(seed, 0x9e3779b1) ^ 0x5bd1e995
    words[C.FAULTS] = Math.imul(seed, 0x85ebca77) ^ 0x2545f491
    for (const actor of upTo(actors)) {
      resetRow(words, times, actor)
      words[rowOf(actor) + A.UNFINISHED] = 1
      words[rowOf(actor) + A.PRIORITY] = draw(words, C.SCHEDULE) >>> 1
    }
    for (const [actor, step, goesOn = 0] of deaths) {
      words[rowOf(actor) + A.DIES_AT] = step
      words[rowOf(actor) + A.GOES_ON] = goesOn
    }
    // A shorter plan may have fewer actors than the script knew.
    if (schedule.policy === Policy.SCRIPT) return schedule.first < actors ? schedule.first : 0
    if (schedule.policy === Policy.RANDOM) {
      words[C.PLAIN_ODDS] = schedule.plain * FAIR
      words[C.ATOMIC_ODDS] = schedule.atomic * FAIR
      return below(words, C.SCHEDULE, actors)
    }
    words[C.PLAIN_ODDS] = words[C.ATOMIC_ODDS] = FAIR >>> 4
    for (const [i, point] of schedule.points.slice(0, CHANGE_POINTS).entries())
      words[POINTS_AT + i] = point
    const priority = (actor: number): number => words[rowOf(actor) + A.PRIORITY]!
    return upTo(actors).reduce((a, b) => (priority(b) > priority(a) ? b : a))
  }
  private give(actor: number): void {
    Atomics.store(this.words, rowOf(actor) + A.TURN, Turn.OURS)
    Atomics.notify(this.words, rowOf(actor) + A.TURN)
  }
  private await(at: C, count: number): void {
    const { words } = this
    let seen = Atomics.load(words, at)
    for (let end = performance.now() + HANG_MS; seen < count;) {
      rest(words, at, seen)
      const before = seen
      seen = Atomics.load(words, at)
      if (seen !== before) end = performance.now() + HANG_MS
      if (performance.now() > end)
        throw new Error(
          `a thread does not go on, or Bun has ended it: ready ${words[C.READY]}, parked ${words[C.PARKED]}, ${this.describe()}`,
        )
    }
  }
  private describe(): string {
    const { words } = this
    const actors = upTo(words[C.ACTORS]!).map((actor) => {
      const row = rowOf(actor)
      return `${actor} is ${Status[words[row + A.STATUS]!]} after ${words[row + A.STEPS]}`
    })
    return actors.join(", ")
  }

  /** `count` rows of `size` words each, from `at` on. */
  private rows(at: number, count: number, size: number): readonly (readonly number[])[] {
    return upTo(count).map((i) =>
      Array.from(this.words.subarray(at + i * size, at + (i + 1) * size)),
    )
  }
  private outcome({ plan }: Case<Plan>, first: number): Outcome<Plan> {
    const { words, times, memories } = this
    const end: End = words[C.END]!
    const notes = this.rows(NOTES_AT, words[C.NOTES]!, NOTE_WORDS).map((row): Note => {
      const [actor, kind, a, b, d, step, at] = row as NoteRow
      return { actor, kind, a, b, d, step, at }
    })
    const pauses = this.rows(PAUSES_AT, words[C.PAUSES]!, PAUSE_WORDS).map(
      ([actor, step, us]): Pause => [actor!, step!, us! / MICROSECONDS],
    )
    const switches = this.rows(SWITCHES_AT, words[C.SWITCHES]!, SWITCH_WORDS)
    return {
      end,
      message: readText(words, C.MESSAGE, this.control.message) || this.describe(),
      plan,
      memories,
      notes,
      steps: words[C.STEPS]!,
      first,
      switches: switches as readonly (readonly number[])[] as readonly Switch[],
      pauses,
      hash: [words[C.HASH_A]!, words[C.HASH_B]!]
        .map((word) => (word >>> 0).toString(16).padStart(8, "0"))
        .join(""),
      clock: times[T.CLOCK]!,
    }
  }
  /** So many of the first accesses of the last run are not among `accesses`, because it made too many. */
  get forgotten(): number {
    return Math.max(0, this.words[C.TRACED]! - MAX_TRACED)
  }
  /** Of the last run, if it was run with `keep`. */
  *accesses(): Generator<Access> {
    const { words } = this
    const count = words[C.TRACED]!
    for (let i = this.forgotten; i < count; i++) {
      const at = TRACE_AT + (i % MAX_TRACED) * TRACE_WORDS
      const [what, address, value, step, own] = words.subarray(at, at + TRACE_WORDS) as unknown as [
        number,
        number,
        number,
        number,
        number,
      ]
      yield {
        actor: what & 0xff,
        op: (what >> 8) & 0xff,
        memory: (what >> 16) - 1,
        address,
        value,
        step,
        own,
      }
    }
  }
}

/** The same run again, told only where the actors changed and who was put aside. */
export function scripted<Plan>(one: Case<Plan>, outcome: Outcome<Plan>): Case<Plan> {
  const { first, switches, pauses } = outcome
  const schedule = { policy: Policy.SCRIPT, first, switches } as const
  return { ...one, asides: undefined, pauses, schedule }
}
