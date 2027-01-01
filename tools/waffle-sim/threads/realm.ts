/** One actor's side of a run: what it waits for, what happens to it, and the record of its accesses. */
import { type Baton, Ended } from "./baton.ts"
import { C, MAX_TRACED, Result, TRACE_AT, TRACE_WORDS } from "./control.ts"
import type { Mail } from "./mail.ts"
import type { Subject, Watch } from "./subject.ts"

/** What an access does to a word. */
export enum Op {
  READ = 0,
  WRITE = 1,
  LOAD = 2,
  STORE = 3,
  /** Any atomic operation that reads and writes. */
  CHANGE = 4,
  WAIT = 5,
  WAIT_ASYNC = 6,
  NOTIFY = 7,
  /** Half of a copy from the memory under test, or into it. Its value is how many words that touched, from its address on. */
  READ_MANY = 8,
  WRITE_MANY = 9,
}
/** How `Atomics.wait` ends. */
export const Wake = { OK: "ok", NOT_EQUAL: "not-equal", TIMED_OUT: "timed-out" } as const
export type Wake = (typeof Wake)[keyof typeof Wake]

interface Timer {
  /** Tasks of one queue keep their order. */
  readonly queue: unknown
  readonly at: number
  readonly run: () => void
}
/** A promise of `Atomics.waitAsync`. */
interface Promised {
  readonly waiter: number
  /** The same for all that wait for one word. */
  readonly word: string
  readonly at: number
  readonly settle: (how: Wake) => void
}
/** The memory that a `Watch` looks at. The memories count from 1, and 0 is memory that no other actor has. */
const WATCHED = 1
export const OWN_MEMORY = 0
/** Browsers let some time pass before the shortest timer. Without it, whoever asks again and again would never let time pass. */
const SHORTEST_TIMER_MS = 1

export class Realm {
  readonly timers = new Map<number, Timer>()
  readonly promised = new Set<Promised>()
  /** Whoever waits for the end of an actor. */
  readonly mourners = new Map<number, (() => void)[]>()
  private lastTimer = 0
  /** What went wrong where nobody waited for it. */
  failure: { readonly error: unknown } | undefined
  watch: Watch | undefined
  /** What to do with messages. Until somebody says so, they wait. */
  receive: ((from: number, data: unknown) => void) | undefined
  /** Set for a page: its thread may not sleep. */
  private isMainThread = false

  private readonly words: readonly Int32Array[]

  constructor(
    readonly baton: Baton,
    private readonly buffers: readonly SharedArrayBuffer[],
    readonly mail: Mail,
    private readonly quiet: Subject<unknown>["isQuiet"],
  ) {
    this.words = buffers.map((buffer) => new Int32Array(buffer))
    baton.peek = (memory, address) => this.words[memory - 1]![address]!
  }
  /** The number of a memory under test, or nothing for any other. */
  idOf(buffer: unknown): number | undefined {
    const at = this.buffers.indexOf(buffer as SharedArrayBuffer)
    return at < 0 ? undefined : at + 1
  }

  /** Whether a plain access is no step, see `Subject.isQuiet`. Whoever is over makes no such access either. */
  isQuiet(id: number, address: number): boolean {
    const { baton, quiet } = this
    if (baton.over) throw baton.over
    return quiet?.(id - 1, address) ?? false
  }
  /** Notes an access that was made, and what stood there if `value` does not say it. Equal hashes stand for equal runs. */
  saw(op: Op, id: number, address: number, value: number, found = value): void {
    const { c, me, steps } = this.baton
    this.baton.saw(address, found)
    const what = me | (op << 8) | (id << 16)
    const mixed = Math.imul(c[C.HASH_A]! ^ what, 0x9e3779b1) ^ address
    c[C.HASH_A] = Math.imul((mixed << 13) | (mixed >>> 19), 0x85ebca77) ^ value
    c[C.HASH_B] = (Math.imul(c[C.HASH_B]! ^ found, 31) + c[C.HASH_A]!) | 0
    if (c[C.KEEP] === 0) return
    const at = TRACE_AT + (c[C.TRACED]!++ % MAX_TRACED) * TRACE_WORDS
    for (const [i, word] of [what, address, value, c[C.STEPS]!, steps].entries()) c[at + i] = word
  }
  /** The same for half of a copy, which has touched so many words from this one on. */
  sawMany(op: Op.READ_MANY | Op.WRITE_MANY, id: number, address: number, count: number): void {
    const words = this.words[id - 1]!
    let found = 0
    for (let at = address; at < address + count; at++)
      found = (Math.imul(found, 31) + words[at]!) | 0
    this.saw(op, id, address, count, found)
  }
  note(kind: number, a?: number, b?: number, d?: number): void {
    const { baton } = this
    if (baton.over) throw baton.over
    baton.settle()
    baton.note(baton.me, kind, a, b, d)
  }
  /** What nobody has caught ends the run. Only an actor's own end does not: nobody hears of an error in a Worker that is gone. */
  fail(error: unknown): void {
    if (this.baton.over || error instanceof Ended) return
    this.failure ??= { error }
    this.baton.report(error)
  }

  beMainThread(): void {
    this.isMainThread = true
  }
  setTimeout(callback: (...args: unknown[]) => void, ms = 0, ...args: unknown[]): number {
    return this.later(this.timers, Math.max(SHORTEST_TIMER_MS, ms), () => callback(...args))
  }
  /** A task of this actor's event loop. */
  later(queue: unknown, ms: number, run: () => void): number {
    const id = ++this.lastTimer
    this.timers.set(id, { queue, at: this.baton.clock + ms, run })
    return id
  }

  /** `Atomics.wait`. */
  sleep(id: number, address: number, isExpected: () => boolean, ms: number): Wake {
    // As the specification has it: before the value is looked at, so also when there would be nothing to wait for.
    if (this.isMainThread) throw new TypeError("Atomics.wait cannot be called in this context")
    const { baton } = this
    baton.step(C.ATOMIC_ODDS)
    const isEqual = isExpected()
    this.saw(Op.WAIT, id, address, Number(isEqual))
    if (id === WATCHED && !isEqual) this.watch?.staysAwake?.(address)
    if (!isEqual) return Wake.NOT_EQUAL
    if (id === WATCHED) this.watch?.sleeps(address, ms)
    return baton.sleep(id, address, ms) === Result.OK ? Wake.OK : Wake.TIMED_OUT
  }
  /** `Atomics.notify`: how many it has woken. */
  wake(id: number, address: number, count: number): number {
    const { baton } = this
    baton.step(C.ATOMIC_ODDS)
    const woken = baton.notify(id, address, count)
    if (id === WATCHED) this.watch?.wakes(address, woken)
    this.saw(Op.NOTIFY, id, address, woken.length)
    return woken.length
  }
  /** Tells the `Watch` of an atomic access that has changed something. */
  changed(id: number, address: number, old: number, now: number): void {
    if (id === WATCHED && old !== now) this.watch?.changed(address, old, now)
  }
  /** The same for a plain store. */
  stored(id: number, address: number, old: number, now: number): void {
    if (id === WATCHED && old !== now) this.watch?.stored?.(address, old, now)
  }
  /** Tells it of every `Atomics.load`. */
  loaded(id: number, address: number, value: number): void {
    if (id === WATCHED) this.watch?.loaded?.(address, value)
  }
  /** And of every plain read of a word in TypeScript. */
  read(id: number, address: number, value: number): void {
    if (id === WATCHED) this.watch?.read?.(address, value)
  }
}

/** Of the run that this thread is in. It runs one actor at a time. */
export let realm: Realm
export function enter(next: Realm): Realm {
  realm = next
  return realm
}
