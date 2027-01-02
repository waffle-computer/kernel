/** When one thread of a program exchanges its shared mappings, and with which turn it leaves its notes. */
import { M, MEMORY_BASE } from "../../tables/layout.ts"
import { ATOMIC_FENCE, atomicInstruction } from "../exchange/atomic.ts"
import type { HeldPart } from "../exchange/exchange.ts"
import type { MappingRange } from "../exchange/thread.ts"
import {
  type AtomicInstruction,
  type FilledMap,
  isFarBehind,
  PartExchange,
  STALE,
  type ThreadOptions,
} from "./part.ts"
import type { Steps, ThreadEnded } from "./steps.ts"

const FIRST = 0
const NO_RESULT = 0n

/** For `ThreadOptions.inside`: how many threads of this memory can store now. Ask it with Busy held. */
export function threadsIn(words: Int32Array, memory: number): () => number {
  const row = MEMORY_BASE + memory * M.WORDS
  return () => Atomics.load(words, row + M.In) + Atomics.load(words, row + M.InNext)
}

const hasNews = ({ brings, seen }: FilledMap): boolean => brings !== seen

/**
 * One thread of one program in one memory. Each operation has to be run to its end before the next one begins, see `Steps`.
 */
export class ThreadTurns {
  private readonly parts: PartExchange
  /** The turn of the last In, until this thread is out again. */
  private entered: number | undefined

  constructor(private readonly options: ThreadOptions) {
    this.parts = new PartExchange(options)
  }

  /** Before the first store of a program or of a new thread. */
  *start(): Steps<void> {
    this.parts.start(this.options.notes)
    yield* this.enter()
  }

  /** After a sleep, and before the kernel writes the result of the call into the program. */
  *enter(): Steps<void> {
    if (this.entered !== undefined) throw new Error("The thread is in already")
    this.entered = this.parts.goIn()
    this.setTurn()
    yield* this.exchangeEach(hasNews)
  }

  /** Before a sleep, and at the end. It stores nothing until it enters again. */
  leave(): void {
    this.checkIn()
    this.parts.goOut()
    this.entered = undefined
  }

  /**
   * Before a call: what this program has stored goes to the files. What others have brought comes too, because it goes in anew.
   *
   * It is one kernel call when nothing is new. A thread between the sample and its way in could be asleep there while the turns of
   * its siblings go round.
   */
  *before(): Steps<void> {
    this.checkIn()
    const { entered, since } = this.parts.renew()
    this.entered = entered
    this.setTurn()
    const { run } = this.options
    // A mapping without new stores needs no Busy until it is far behind.
    const isDue = (map: FilledMap): boolean =>
      hasNews(map) || isFarBehind(map, since) || run.hasStores(map)
    yield* this.exchangeEach(isDue, since)
  }

  /** When a call returns. Nobody has asked `since` here, so Brought stays. */
  *after(): Steps<void> {
    this.setTurn()
    yield* this.exchangeEach(hasNews)
  }

  /** A fence, a turn check, and a signal before its handler: everything goes out first, and then everything comes in. */
  *barrier(): Steps<void> {
    yield* this.before()
    yield* this.after()
  }

  /** `__waffle_atomic` without the waits and `notify`, which belong to the futexes. */
  *atomic(opcode: number, address: number, first: bigint, second: bigint): Steps<bigint> {
    if (opcode === ATOMIC_FENCE) {
      yield* this.barrier()
      return NO_RESULT
    }
    const op = atomicInstruction(opcode, address, first, second)
    if (!this.parts.find(op.address, op.width)) return this.inPrivate(op)
    yield* this.before()
    const value = yield* this.inPart(op)
    yield* this.after()
    return value
  }

  /** Before each write of the kernel into the program, with the turn that this thread is in. */
  note(address: number, bytes: number): void {
    this.setTurn()
    this.options.run.note(address, bytes)
  }

  /**
   * Fills a new copy, or an upgraded one with its twin, while the caller has Busy and `file`. A throw is a `ThreadEnded`, and Busy
   * is free then.
   */
  fill(range: MappingRange, file: HeldPart): void {
    this.parts.fill(range, file)
  }

  /** For whatever else throws while the caller has Busy: tears the memory, frees Busy, and answers what to throw. */
  tear(cause: unknown): ThreadEnded {
    return this.parts.tear(cause)
  }

  private *inPart(op: AtomicInstruction): Steps<bigint> {
    for (;;) {
      const map = this.parts.find(op.address, op.width)
      // A sibling can have unmapped it since the first look.
      if (!map) return this.inPrivate(op)
      const value = yield* this.parts.exchange(map, undefined, op)
      if (value !== undefined) return value
    }
  }

  private inPrivate(op: AtomicInstruction): bigint {
    const { guest } = this.options
    if (!guest.holds(op.address, op.width))
      throw new WebAssembly.RuntimeError("Atomic access outside the program")
    const { buffer } = guest.memory
    if (!(buffer instanceof SharedArrayBuffer))
      throw new WebAssembly.RuntimeError("Shared mappings need a shared memory")
    return op.apply(buffer, op.address)
  }

  private checkIn(): number {
    if (this.entered === undefined) throw new Error("The thread is not in")
    return this.entered
  }

  private setTurn(): void {
    this.options.run.setTurn(this.checkIn())
  }

  /** Each filled mapping of this memory once, or again when a sibling has unmapped the one where this stood. */
  private *exchangeEach(isDue: (map: FilledMap) => boolean, since?: number): Steps<void> {
    let after = FIRST
    for (;;) {
      const map = this.parts.next(after)
      if (!map) return
      if (map === STALE) {
        after = FIRST
        continue
      }
      if (isDue(map)) yield* this.parts.exchange(map, since)
      after = map.id
    }
  }
}
