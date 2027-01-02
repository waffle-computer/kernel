/** The Wasm imports, signal wrapper and exchange rooms of one physical instance. */
import type { Guest } from "../../abi/guest.ts"
import type { GuestImport } from "../../abi/imports.ts"
import type { BlockingImport, Placement, Seat } from "../../abi/placement.ts"
import { wrapped } from "../../abi/gate.ts"
import type { Task } from "../../worker/task/task.ts"
import type { EntryHost } from "./contract.ts"
import { ATOMIC, type Crossing, crossingOf, MMAP_SHARED } from "./crossings.ts"
import { NoteHeader } from "./notes.ts"
import { OwnRoom } from "./own-room.ts"
import { Rooms } from "./rooms.ts"
import type { NotedProgram } from "../exchange/contract.ts"
import { type Pending, pendingImport } from "./waiting.ts"
import { atomicShim, bounded, type Bounded, MOST_ARGUMENTS, type Ports } from "./shims.ts"

const WAIT32 = "__waffle_wait32"
const WAIT64 = "__waffle_wait64"
/** `(address, expected, timeout, offset)`. */
const [WAIT32_TYPE, WAIT64_TYPE] = ["iiIi", "iIIi"]
/** `(address, count, offset)`. */
const WAKE_TYPE = "iii"

/** Calls of a program that are no imports. */
export enum Special {
  Pause,
  Handler,
  Wait32,
  Wait64,
  Wake,
  COUNT,
}
const special = (index: Special, signature: string, call: WebAssembly.ImportValue): Bounded => ({
  index,
  signature,
  hasResult: true,
  hasAfter: true,
  canSkip: false,
  call,
})
const futex = (index: Special, signature: string, call: WebAssembly.ImportValue): Bounded => ({
  ...special(index, signature, call),
  canSkip: true,
})

/** A program imports only those that it uses. */
const DIRECT_WAITS = [
  [WAIT32, Special.Wait32, WAIT32_TYPE],
  [WAIT64, Special.Wait64, WAIT64_TYPE],
] as const

/** What the instance of a program offers for this. */
export interface EntryImage {
  readonly exports: Partial<NotedProgram> & { readonly __waffle_grow: (pages: number) => number }
  /** Whether it has just left its stack for a fork. Then it must not wait. */
  isCaptured(): boolean
}

/** What the shared imports need from the selected thread image. */
interface Caller {
  readonly pending: Pending | undefined
  readonly value: bigint
  advance(pending: Pending): void
  staying(spec: BlockingImport): BlockingImport
  goesOut(index: number, given: readonly number[]): number
  comesBack(index: number): number
  atomic(op: number, at: number, first: bigint, second: bigint): number
  putAside(): () => void
  leftHandler(): void
}

export class InstanceEntry<T extends Caller> {
  private handler: (() => number) | undefined
  readonly mapping = crossingOf(importOf(MMAP_SHARED))
  image: EntryImage | undefined
  header: NoteHeader | undefined
  /** Only with notes. */
  rooms: Rooms | undefined
  ownRoom: OwnRoom | undefined
  readonly crossings: (Crossing | undefined)[] = []
  /** For the calls, which ask by themselves whether anything is mapped. */
  readonly mapsAt = new WebAssembly.Global({ value: "i32", mutable: true }, 0)
  private readonly wait: WebAssembly.ImportValue
  private readonly ports: Ports

  constructor(
    private active: T,
    host: EntryHost,
    private readonly seat: Seat<Task>,
    private readonly guest: Guest,
    placement: Pick<Placement<Task>, "blocking">,
  ) {
    const { broken } = seat
    this.wait = placement.blocking(
      seat,
      active.staying(
        pendingImport(
          host,
          seat,
          (pending) => this.active.advance(pending),
          () => this.active.pending,
        ),
      ),
    )
    const small = "i".repeat(MOST_ARGUMENTS + 1)
    const before = (index: number, ...args: number[]): number => this.active.goesOut(index, args)
    const after = (index: number): number => this.active.comesBack(index)
    this.ports = {
      before: wrapped(small, before as WebAssembly.ImportValue, broken),
      after: wrapped("i", after, broken),
      wait: this.wait,
      tables: host.maps.tables,
      mapsAt: this.mapsAt,
    }
    seat.notes.push({
      putAside: () => this.active.putAside(),
      forget: () => {},
      leave: () => this.active.leftHandler(),
    })
  }

  select(next: T): void {
    this.active = next
  }
  get current(): T {
    return this.active
  }

  // What the program calls

  /**
   * Puts an exchange around the imports that others can see, and around the mapped atomic instructions. Answers what the program
   * has to call instead of `memory.atomic.notify`, which is no import: the kernel puts it into the program's table.
   */
  surround(
    imports: Record<string, Record<string, WebAssembly.ImportValue>>,
    wanted: readonly GuestImport[],
    wake: WebAssembly.ImportValue,
  ): WebAssembly.ImportValue {
    const calls: (Bounded & GuestImport)[] = []
    for (const { module, name } of wanted) {
      const crossing = crossingOf({ module, name })
      const call = imports[module]?.[name]
      if (!crossing || !call) continue
      const { signature, hasResult, isQuiet } = crossing
      const index = Special.COUNT + this.crossings.push(crossing) - 1
      const hasAfter = !isQuiet
      // That one asks the host first, and changes the bounds of what is mapped.
      const canSkip = crossing !== this.mapping
      calls.push({ module, name, index, signature, hasResult, hasAfter, canSkip, call })
    }
    const made = bounded(calls, this.ports)
    for (const [i, { module, name }] of calls.entries()) imports[module]![name] = made[i]!
    const own = imports.runtime_proc ?? {}
    if (!wanted.some(({ module, name }) => `${module}.${name}` === ATOMIC))
      return this.surroundFutexes(own, wake)
    // Its waits and wakes in a mapping come through that one, and only those in private memory by themselves.
    own.__waffle_atomic = this.atomics(own[WAIT32]!, own[WAIT64]!, wake)
    return wake
  }
  /**
   * Of a program whose instructions nobody has prepared for mappings, so that each of its waits and wakes can be in one. A waiter
   * looks at the word in the file, so whoever wakes has to bring its own word there first.
   */
  private surroundFutexes(
    own: Record<string, WebAssembly.ImportValue>,
    wake: WebAssembly.ImportValue,
  ): WebAssembly.ImportValue {
    const waits = DIRECT_WAITS.filter(([name]) => own[name])
    const calls = [futex(Special.Wake, WAKE_TYPE, wake)].concat(
      waits.map(([name, index, type]) => futex(index, type, own[name]!)),
    )
    const made = bounded(calls, this.ports)
    for (const [i, [name]] of waits.entries()) own[name] = made[i + 1]!
    return made[0]!
  }
  private atomics(
    one: WebAssembly.ImportValue,
    two: WebAssembly.ImportValue,
    three: WebAssembly.ImportValue,
  ): WebAssembly.ImportValue {
    const [wait32, wait64, wake] = bounded(
      [
        futex(Special.Wait32, WAIT32_TYPE, one),
        futex(Special.Wait64, WAIT64_TYPE, two),
        futex(Special.Wake, WAKE_TYPE, three),
      ],
      this.ports,
    ) as [WebAssembly.ImportValue, WebAssembly.ImportValue, WebAssembly.ImportValue]
    const begin = (op: number, at: number, first: bigint, second: bigint): number =>
      this.active.atomic(op, at >>> 0, first, second)
    return atomicShim({
      wait32,
      wait64,
      wake,
      begin: wrapped("iiII", begin as WebAssembly.ImportValue, this.seat.broken),
      wait: this.wait,
      value: () => this.active.value,
    })
  }
  /** Around the question in the middle of a long instruction whether the program's turn is over. */
  aroundPause(pause: WebAssembly.ImportValue): WebAssembly.ImportValue {
    return bounded([special(Special.Pause, "i", pause)], this.ports)[0]!
  }
  /** Around `__waffle_signal_dispatch`: a handler sees all that others have stored, and what it stores goes out before the call goes on. */
  aroundHandlers(dispatch: () => number): () => number {
    const call = dispatch as unknown as WebAssembly.ImportValue
    return (this.handler ??= bounded(
      [special(Special.Handler, "", call)],
      this.ports,
    )[0] as unknown as () => number)
  }

  // Who runs in it

  connect(image: EntryImage): void {
    this.image = image
    const { __waffle_grow: grow, store_notes: notes } = image.exports
    this.ownRoom = new OwnRoom(this.guest, grow)
    this.header = notes && new NoteHeader(this.guest.memory, notes.value >>> 0)
    this.rooms = this.header && new Rooms(this.guest, this.header, grow)
  }
}

function importOf(key: string): GuestImport {
  const [module, name] = key.split(".") as [string, string]
  return { module, name }
}
