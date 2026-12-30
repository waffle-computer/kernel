/** When one thread of a program exchanges its shared mappings, and with which turn it leaves its notes. */
import { M, MEMORY_BASE } from "../../core.ts"
import { Turn } from "../calls.ts"
import { ATOMIC_FENCE, atomicInstruction } from "../exchange/atomic.ts"
import type { HeldPart } from "../exchange/exchange.ts"
import { ABSENT, type MappingRange } from "../exchange/thread.ts"
import {
  type AtomicInstruction,
  type FilledMap,
  type MapReference,
  PartExchange,
  STALE,
  type ThreadOptions,
} from "./part.ts"
import type { Steps, ThreadEnded } from "./steps.ts"

const FIRST = 0
const NO_RESULT = 0n
/**
 * Turns are compared by their difference, so Brought may not fall behind by half of all numbers. A mapping without new stores
 * needs no Busy until it is this far behind: what has an older note than Brought has none that is newer than `since` either.
 */
const MOST_TURNS_BEHIND = 2 ** 30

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
    this.parts.turn(Turn.Start, this.options.notes)
    yield* this.enter()
  }

  /** After a sleep, and before the kernel writes the result of the call into the program. */
  *enter(): Steps<void> {
    if (this.entered !== undefined) throw new Error("The thread is in already")
    this.goIn()
    yield* this.exchangeEach(hasNews)
  }

  /** Before a sleep, and at the end. It stores nothing until it enters again. */
  leave(): void {
    const { entered } = this
    if (entered === undefined) throw new Error("The thread is not in")
    this.entered = undefined
    this.parts.turn(Turn.Out, entered)
  }

  /** Before a call: what this program has stored goes to the files. What others have brought comes too, because it goes in anew. */
  *before(): Steps<void> {
    this.leave()
    const since = this.parts.turn(Turn.Since)
    this.goIn()
    const { run } = this.options
    const isDue = (map: FilledMap): boolean =>
      hasNews(map) || run.hasStores(map) || isBehind(map, since)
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
   * One mapping that this takes Busy for, as in `munmap` and `msync`. Brought stays, because nobody has asked
   * `since`. False when the mapping has gone or isn't filled.
   */
  *exchange(map: MapReference): Steps<boolean> {
    return (yield* this.parts.exchange(map)) !== undefined
  }

  /** The same while the caller has Busy and `file`. A throw is a `ThreadEnded`, and Busy is free then. */
  exchangeHeld(map: MapReference, file: HeldPart): boolean {
    return this.parts.exchangeHeld(map, file)
  }

  /** Fills a new copy, or an upgraded one with its twin, while the caller has Busy and `file`. Throws as `exchangeHeld`. */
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

  private goIn(): void {
    this.entered = this.parts.turn(Turn.In)
    this.setTurn()
  }

  private setTurn(): void {
    if (this.entered === undefined) throw new Error("The thread is not in")
    this.options.run.setTurn(this.entered)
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

/** A mapping for reading looks at no notes. */
function isBehind({ brought, twin }: FilledMap, since: number): boolean {
  return twin !== ABSENT && (since - brought) >>> 0 >= MOST_TURNS_BEHIND
}
