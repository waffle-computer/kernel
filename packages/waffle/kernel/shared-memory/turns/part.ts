import { EAGAIN, EINTR } from "../../../core/control/errno.ts"
import type { Guest } from "../../abi/guest.ts"
import type { RustCore } from "../../core/core.ts"
import { Answer } from "../../core/shared-numbers.ts"
import { Busy, MapFlag, MappingCalls, Turn } from "../calls.ts"
import type { atomicInstruction } from "../exchange/atomic.ts"
import type { HeldPart, loadExchange } from "../exchange/exchange.ts"
import { ABSENT, type MappingRange } from "../exchange/thread.ts"
import { Ending, type Steps, ThreadEnded, type Wait, WaitFor } from "./steps.ts"

const ALONE = 1
const NOTHING_READ = 0n
/** A mapping that nobody stores in is taken once in so many turns, long before the numbers have gone round. */
const MOST_TURNS_BEHIND = 2 ** 30
/** Each takes 60 bytes or more in every engine, so these are 16 KB. */
const FRAMES_AHEAD = 256
/** Throws at once when the stack is nearly full, and not in the middle of an exchange. */
const tryStack = (frames: number): number => (frames === 0 ? 0 : tryStack(frames - 1) + 1)

export type ExchangeBinding = ReturnType<Awaited<ReturnType<typeof loadExchange>>>
export type AtomicInstruction = ReturnType<typeof atomicInstruction>

export interface ThreadOptions {
  readonly core: Pick<RustCore, "kernel" | "stage" | "whole" | "around">
  readonly caller: number
  readonly guest: Guest
  /** Where the program's store notes begin, or 0 when it has none. */
  readonly notes: number
  readonly run: ExchangeBinding
  /** The buffers that this Worker has been sent. */
  readonly homes: { get(part: number): SharedArrayBuffer | undefined }
  /** Borrows a part for one exchange. Busy is held, and the kernel has just said this `brings`. */
  hold(part: number, buffer: SharedArrayBuffer, brings: bigint): HeldPart
  /** How many threads of this memory can store now. */
  inside(): number
}

/** What names a mapping for as long as it exists. A row alone can belong to another one after a wait. */
export interface MapReference {
  readonly id: number
  readonly part: number
  readonly copy: number
  readonly bytes: number
}

/** A filled mapping. The twin is absent when the program may not write there now. */
export interface FilledMap extends MapReference, MappingRange {
  readonly seen: bigint
  readonly brought: number
  readonly brings: bigint
}

/**
 * Whether Brought has to come closer although nothing is new. The exchange takes what the notes name, as always: no store is left
 * behind that long. A mapping for reading has no notes.
 */
export function isFarBehind({ brought, twin }: FilledMap, since: number): boolean {
  return twin !== ABSENT && (since - brought) >>> 0 >= MOST_TURNS_BEHIND
}

/** The row that a walk stood on has gone. */
export const STALE = "stale"

enum Attempt {
  Again,
  ReadOnly,
}

/** One thread's kernel calls, and its exchange of one part under Busy. */
export class PartExchange {
  private readonly calls: MappingCalls

  constructor(private readonly options: ThreadOptions) {
    this.calls = new MappingCalls(options.core)
  }

  /** Before the first In of a program. It says where the store notes are. */
  start(notes: number): void {
    const { caller } = this.options
    this.done(this.locked(() => this.calls.call("mapping_turn", caller, Turn.Start, notes)))
  }

  /** The full unsigned turn that the thread is in now. */
  goIn(): number {
    this.pass(Turn.In)
    return Number(this.calls.first())
  }

  goOut(): void {
    this.pass(Turn.Out)
  }

  /** Out and in again, and the newest turn that nobody was in from before it meanwhile. */
  renew(): { readonly entered: number; readonly since: number } {
    this.pass(Turn.Renew)
    return this.calls.turns()
  }

  /**
   * A full stack is noticed before anything changes, and the program may go on. Whatever is thrown after that can hide that the
   * thread has changed its turn already, because the kernel hears of other work when it gives its lock back. The thread would note
   * its next stores with the wrong turn, so it ends. Nobody makes such a call once more.
   */
  private pass(action: Turn): void {
    const { caller } = this.options
    tryStack(FRAMES_AHEAD)
    const call = (): number => {
      try {
        return this.calls.call("mapping_turn", caller, action, 0)
      } catch (cause) {
        throw new ThreadEnded(Ending.Lost, { cause })
      }
    }
    this.done(this.locked(call))
  }

  find(address: number, bytes: number): FilledMap | undefined {
    const { caller } = this.options
    return this.described(
      this.locked(() => this.calls.call("mapping_find", caller, address, bytes)),
    )
  }

  /** The one behind `after`, or the first one behind 0. `undefined` after the last one. */
  next(after: number): FilledMap | undefined | typeof STALE {
    const { caller } = this.options
    const id = this.locked(() => this.calls.call("mapping_next", caller, after))
    return id === -EAGAIN ? STALE : this.described(id)
  }

  /**
   * Both ways at once, with an atomic instruction in between if there is one, whose old value it answers. The thread is in, and
   * has told the binding its turn. `since` is what its last `renew` has said, and only then Brought moves. `undefined` when the
   * mapping has gone.
   */
  *exchange(from: MapReference, since?: number, op?: AtomicInstruction): Steps<bigint | undefined> {
    let map: MapReference | undefined = from
    while (map) {
      const result = this.attempt(map, since, op)
      if (typeof result === "bigint") return result
      if (result === Attempt.ReadOnly) throw new ThreadEnded(Ending.ReadOnly)
      if (typeof result === "object") yield result
      map = this.again(map)
    }
    return undefined
  }

  /** Copy and twin get the file's bytes. The caller has the part, and says `mapping_fill` after this. */
  fill(range: MappingRange, file: HeldPart): void {
    this.orTorn(() => this.options.run.fill(range, file))
  }

  /**
   * Something threw with Busy. Marks the memory first and gives Busy back after that. A Worker that was told to stop throws here
   * once more, and leaves both to whoever buries it.
   */
  tear(cause: unknown): ThreadEnded {
    const { caller } = this.options
    this.done(this.locked(() => this.calls.call("mapping_turn", caller, Turn.Torn, 0)))
    return cause instanceof ThreadEnded ? cause : new ThreadEnded(Ending.Broken, { cause })
  }

  private orTorn<T>(work: () => T): T {
    try {
      return work()
    } catch (cause) {
      throw this.tear(cause)
    }
  }

  /** The same mapping as it is now. */
  private again({ id, part, copy, bytes }: MapReference): FilledMap | undefined {
    const now = this.find(copy, bytes)
    return now?.id === id && now.part === part ? now : undefined
  }

  private attempt(
    map: MapReference,
    since: number | undefined,
    op: AtomicInstruction | undefined,
  ): Wait | Attempt | bigint {
    const { part } = map
    const { caller, homes } = this.options
    const buffer = homes.get(part)
    if (!buffer) return { kind: WaitFor.Buffer, part }
    tryStack(FRAMES_AHEAD)
    const holder = this.locked(() => this.calls.call("mapping_busy", caller, part, Busy.Take))
    if (holder > 0) return { kind: WaitFor.Busy, part, holder }
    if (holder === -EAGAIN) return Attempt.Again
    this.checked(holder)
    return this.orTorn(() => {
      const result = this.held(map, buffer, since, op)
      this.done(this.locked(() => this.calls.call("mapping_busy", caller, part, Busy.Release)))
      return result
    })
  }

  /** Nothing from here on waits for anything but the kernel's lock. */
  private held(
    before: MapReference,
    buffer: SharedArrayBuffer,
    since: number | undefined,
    op: AtomicInstruction | undefined,
  ): Attempt | bigint {
    const now = this.again(before)
    if (!now) return Attempt.Again
    if (op?.canStore && now.twin === ABSENT) return Attempt.ReadOnly
    return this.publish(now, this.options.hold(now.part, buffer, now.brings), since, op)
  }

  private publish(now: FilledMap, file: HeldPart, since?: number, op?: AtomicInstruction): bigint {
    const { caller, inside, run } = this.options
    // Whoever comes in from now on sees that Brings isn't Seen, and waits for Busy.
    const alone = inside() === ALONE
    const map = { ...now, alone }
    const { seen, value } = op
      ? run.exchange(map, file, op.onFile(file.buffer))
      : { seen: run.exchange(map, file), value: NOTHING_READ }
    const advances = since !== undefined
    this.done(
      this.locked(() =>
        this.calls.call("mapping_exchange", caller, now.id, seen, since ?? 0, advances),
      ),
    )
    return value
  }

  /** `awaitLock` throws in a Worker that was told to stop. */
  private locked(call: () => number): number {
    for (;;) {
      const answer = call()
      if (answer !== Answer.BUSY) return answer
      this.options.core.around.awaitLock()
    }
  }

  private checked(answer: number): number {
    if (answer >= 0) return answer
    if (answer === -EINTR) throw new ThreadEnded(Ending.Torn)
    throw new Error(`A mapping call failed (${answer})`)
  }

  private done(answer: number): void {
    if (this.checked(answer) !== Answer.DONE)
      throw new Error(`Unexpected answer of a mapping call (${answer})`)
  }

  private described(answer: number): FilledMap | undefined {
    const id = this.checked(answer)
    if (id === 0) return undefined
    const { flags, twin, ...map } = this.calls.map()
    return { ...map, id, twin: flags & MapFlag.Write ? twin : ABSENT }
  }
}
