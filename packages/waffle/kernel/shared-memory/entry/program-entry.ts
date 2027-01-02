/**
 * The calls, handlers and sleeps of one program that can map files, with an exchange around each. The host says who runs in
 * it, with `begin`, before the first store. From there to `leave` the thread counts as one that can store, except while it
 * sleeps in a call.
 */
import { EIO, ENOMEM } from "../../../core/control/errno.ts"
import type { Guest } from "../../abi/guest.ts"
import type { GuestImport } from "../../abi/imports.ts"
import type { BlockingImport, Placement, Seat } from "../../abi/placement.ts"
import { BLOCK } from "../../abi/calls.ts"
import { SLOW, wrapped } from "../../abi/gate.ts"
import { LEAVE } from "../../abi/trap.ts"
import { Signal } from "../../abi/wire.ts"
import { NONE, signaled } from "../../tables/layout.ts"
import { ForRoom, type Task } from "../../worker/task/task.ts"
import type { NotedProgram } from "../exchange/contract.ts"
import type { MappingRange, Workspace } from "../exchange/thread.ts"
import type { EntryHost, Pause, Steps, WorkingThread } from "./contract.ts"
import { ATOMIC, type Crossing, crossingOf, MMAP_SHARED, type Range } from "./crossings.ts"
import { LazyExchange } from "./lazy.ts"
import { NO_ROOM, NoteHeader } from "./notes.ts"
import { OwnRoom } from "./own-room.ts"
import { Rooms } from "./rooms.ts"
import { Missing, Running } from "./running.ts"
import { atomicShim, bounded, type Bounded, MOST_ARGUMENTS, type Ports } from "./shims.ts"
import { finished, finishedAsleep, type Pending, pendingImport } from "./waiting.ts"

/** Those of crates/kernel/abi/src/mappings.rs that may change no mapping. A map without a place only asks how much it takes. */
enum Operation {
  Map = 1,
  Sync = 5,
}
/** The i32 arguments of `mmap_shared`. */
const [OPERATION, COPY, CAPACITY] = [0, 6, 8]
const WAIT32 = "__waffle_wait32"
const WAIT64 = "__waffle_wait64"
/** `(address, expected, timeout, offset)`. */
const [WAIT32_TYPE, WAIT64_TYPE] = ["iiIi", "iIIi"]
/** `(address, count, offset)`. */
const WAKE_TYPE = "iii"

/** Calls of a program that are no imports. */
enum Special {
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

/** Among the i32 arguments of the two waits. */
const [ADDRESS, OFFSET32, OFFSET64] = [0, 2, 1]
/** The byte that a wait looks at. Undefined for any other call. */
function waitedFor(index: number, args: readonly number[]): number | undefined {
  if (index === Special.Wait32) return args[ADDRESS]! + args[OFFSET32]!
  if (index === Special.Wait64) return args[ADDRESS]! + args[OFFSET64]!
  return undefined
}

/** What the instance of a program offers for this. */
export interface EntryImage {
  readonly exports: Partial<NotedProgram> & { readonly __waffle_grow: (pages: number) => number }
  /** Whether it has just left its stack for a fork. Then it must not wait. */
  isCaptured(): boolean
}
/** Where a call of the program sleeps. */
export type Sleep = (p: Task) => Promise<void>
/** How a call waits for an exchange, and whether somebody has ended its program meanwhile. */
export interface Asleep {
  readonly sleep: Sleep
  readonly isOver: (p: Task) => boolean
}

/** One thread of a program, from its first store in an image to its last one there. */
export interface EnteredThread {
  /** Whether it can store now. Not while it sleeps in a call. */
  readonly isIn: boolean
  start(): Promise<void>
  before(): Promise<void>
  leave(): void
  /** The caller has the part. When this throws, it has it no more, and the memory is torn. */
  fill(part: number, range: MappingRange, buffer: SharedArrayBuffer): void
}
export class ProgramEntry {
  private image: EntryImage | undefined
  private header: NoteHeader | undefined
  /** Only with notes. */
  private rooms: Rooms | undefined
  private ownRoom: OwnRoom | undefined
  private running: Running | undefined
  /** An exchange or `mapping_work` waits inside of a call. The thread is in meanwhile, and runs nothing. */
  private stays = false
  private pending: Pending | undefined
  /** The address that the program waits at, if that can be mapped. */
  private waitsAt: number | undefined
  /** The same of the call that a handler has interrupted. */
  private waitedAt: number | undefined
  /** Where the call that is made now may write. */
  private written: readonly Range[] = []
  private value = 0n
  private readonly crossings: (Crossing | undefined)[] = []
  /** For the calls, which ask by themselves whether anything is mapped. */
  private readonly mapsAt = new WebAssembly.Global({ value: "i32", mutable: true }, 0)
  private readonly wait: WebAssembly.ImportValue
  private readonly ports: Ports

  constructor(
    private readonly host: EntryHost,
    private readonly seat: Seat<Task>,
    private readonly guest: Guest,
    placement: Pick<Placement<Task>, "blocking">,
  ) {
    const { broken } = seat
    this.wait = placement.blocking(
      seat,
      this.staying(
        pendingImport(
          host,
          seat,
          (pending) => this.advance(pending),
          () => this.pending,
        ),
      ),
    )
    const small = "i".repeat(MOST_ARGUMENTS + 1)
    const before = (index: number, ...args: number[]): number => this.goesOut(index, args)
    const after = (index: number): number => this.comesBack(index)
    this.ports = {
      before: wrapped(small, before as WebAssembly.ImportValue, broken),
      after: wrapped("i", after, broken),
      wait: this.wait,
      tables: host.maps.tables,
      mapsAt: this.mapsAt,
    }
    seat.notes.push({
      putAside: () => {
        const { written, running, waitsAt, waitedAt } = this
        const isPublished = running?.isPublished ?? false
        this.waitedAt = waitsAt
        this.waitsAt = undefined
        return () => {
          this.written = written
          this.waitsAt = waitsAt
          this.waitedAt = waitedAt
          running?.publishes(isPublished)
          this.noteWritten()
        }
      },
      // The rest of a call that has waited still writes its results.
      forget: () => {},
      leave: () => {
        this.written = []
        this.waitsAt = undefined
        this.running?.publishes(false)
      },
    })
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
      this.run(this.instruction(op, at >>> 0, first, second))
    return atomicShim({
      wait32,
      wait64,
      wake,
      begin: wrapped("iiII", begin as WebAssembly.ImportValue, this.seat.broken),
      wait: this.wait,
      value: () => this.value,
    })
  }
  /** Around the question in the middle of a long instruction whether the program's turn is over. */
  aroundPause(pause: WebAssembly.ImportValue): WebAssembly.ImportValue {
    return bounded([special(Special.Pause, "i", pause)], this.ports)[0]!
  }
  /** Around `__waffle_signal_dispatch`: a handler sees all that others have stored, and what it stores goes out before the call goes on. */
  aroundHandlers(dispatch: () => number): () => number {
    const call = dispatch as unknown as WebAssembly.ImportValue
    return bounded([special(Special.Handler, "", call)], this.ports)[0] as unknown as () => number
  }

  // Who runs in it

  connect(image: EntryImage): void {
    this.image = image
    const { __waffle_grow: grow, store_notes: notes } = image.exports
    this.ownRoom = new OwnRoom(this.guest, grow)
    this.header = notes && new NoteHeader(this.guest.memory, notes.value >>> 0)
    this.rooms = this.header && new Rooms(this.guest, this.header, grow)
  }

  /** `proc` is the next one that runs here. */
  begin(proc: Task): EnteredThread {
    const { host, guest, header } = this
    const memory = host.kernel.memoryOf(proc.slot)
    if (!this.image || memory === NONE) throw new Error("A program without a shared memory")
    const { store_notes, note_turn } = this.image.exports
    const program = store_notes && note_turn && { store_notes, note_turn }
    const caller = host.caller(proc.slot)
    if (!host.kernel.hasThreads(proc.slot)) this.rooms?.empty()
    const roomOf = (): Workspace => this.roomFor(running)
    const exchange = new LazyExchange(host, guest, { memory, program, roomOf })
    const turns = host.turns({
      caller,
      guest,
      notes: header?.notes ?? 0,
      run: exchange.run,
      homes: exchange.homes,
      memory,
    })
    const running = new Running(turns, exchange, caller, memory, host)
    this.forget()
    this.running = running
    this.mapsAt.value = host.maps.at(memory)
    return this.entered(running)
  }
  private entered(running: Running): EnteredThread {
    const { turns } = running
    return {
      get isIn() {
        return running.isIn
      },
      start: async () => {
        // The copies of a program that comes from elsewhere are filled before this.
        try {
          await finished(this.host, running.start())
        } catch (error) {
          this.drop(running)
          running.abandon()
          throw error
        }
      },
      before: () => {
        // Whatever its last call was in the middle of, it won't go on with that.
        this.forget()
        if (!this.hasMaps(running)) return Promise.resolve()
        return finished(this.host, running.waiting(turns.before()))
      },
      leave: () => {
        this.drop(running)
        running.leave()
      },
      fill: (_part, range, buffer) => turns.fill(range, heldOnlyToRead(buffer)),
    }
  }
  /** Before somebody fills copies for a thread that has not started. */
  readyToFill(): Promise<void> {
    const { running } = this
    return running && this.hasMaps(running) ? running.exchange.ready() : Promise.resolve()
  }
  private forget(): void {
    this.stays = false
    this.pending = undefined
    this.waitsAt = undefined
    this.waitedAt = undefined
    this.written = []
  }

  private roomFor(running: Running): Workspace {
    const { store_notes, note_turn } = this.image!.exports
    if (!this.rooms || !store_notes || !note_turn) return { room: this.ownRoom!.take() }
    // An earlier try can have failed after this.
    if (running.room === NO_ROOM) running.room = this.rooms.take()
    return { program: { store_notes, note_turn }, room: running.room }
  }
  /** It won't run here any more. */
  private drop(running: Running): void {
    running.exchange.leave()
    if (running.room !== NO_ROOM) this.rooms!.give(running.room)
    running.room = NO_ROOM
    if (this.running !== running) return
    this.running = undefined
    this.forget()
  }

  // Around a call

  private hasMaps({ memory }: Running): boolean {
    return this.host.hasMaps(memory)
  }

  /** Before a call. What it answers takes the place of the call, unless it is 0. */
  private goesOut(index: number, given: readonly number[]): number {
    const running = this.inside()
    if (!running) return 0
    if (index === Special.Handler) return this.run(this.handlerBegins(running))
    const crossing = this.crossings[index - Special.COUNT]
    const args = given.map((value) => value >>> 0)
    const isMapping = crossing === this.mapping
    const errno = isMapping ? this.maps(args) : 0
    if (errno !== 0) return errno
    this.written = []
    this.waitsAt = waitedFor(index, args)
    running.publishes(!crossing?.isQuiet)
    if (!this.hasMaps(running)) return 0
    if (crossing) this.written = this.writtenBy(crossing, args)
    // Nobody can see a quiet one, but its first note has to wait for the exchange.
    if (!crossing?.isQuiet || this.lacksExchange(running)) return this.run(this.publishes(running))
    this.noteWritten()
    return 0
  }
  /** After it, and after the kernel's last write. */
  private comesBack(index: number): number {
    const running = this.inside()
    if (!running) return 0
    if (index === Special.Handler) return this.handlerEnds(running)
    this.written = []
    this.waitsAt = undefined
    running.publishes(false)
    if (this.hasMaps(running)) return this.run(running.waiting(running.turns.after()))
    if (this.crossings[index - Special.COUNT] === this.mapping) this.unmapped()
    return 0
  }
  private *publishes(running: Running, waitsAt = this.waitsAt): Steps<void, Pause> {
    if (this.lacksExchange(running)) {
      const failure = yield* running.loaded()
      if (failure !== undefined) throw new Missing("exchange", failure)
    }
    yield* running.waiting(running.turns.before())
    yield* running.waiting(this.canWaitAt(running, waitsAt))
    this.noteWritten()
  }
  /** The call writes where something can be mapped, and this thread has nothing yet that could note it. */
  private lacksExchange({ exchange }: Running): boolean {
    return !exchange.isReady && this.header !== undefined && this.written.length > 0
  }
  /** The kernel compares a word of a file in its buffer, once the thread counts as a waiter. It can't wait for that one then. */
  private *canWaitAt({ caller }: Running, address: number | undefined): Steps<void> {
    if (address === undefined) return
    const { host } = this
    for (;;) {
      const part = host.partAt(caller, address)
      if (part === 0 || host.buffers.get(part)) return
      yield { part }
    }
  }

  private *handlerBegins(running: Running): Steps<void, Pause> {
    running.publishes(false)
    if (!this.hasMaps(running)) return
    yield* running.waiting(running.turns.before())
    yield* running.waiting(running.turns.after())
  }
  private handlerEnds(running: Running): number {
    if (this.image!.isCaptured()) return 0
    running.publishes(true)
    return this.hasMaps(running) ? this.run(this.publishes(running, this.waitedAt)) : 0
  }

  private *instruction(
    opcode: number,
    address: number,
    first: bigint,
    second: bigint,
  ): Steps<void, Pause> {
    const running = this.now()
    this.value = yield* running.waiting(running.turns.atomic(opcode, address, first, second))
  }

  // The kernel's writes

  /** The bytes of a call have to be noted in the turn in which they are written, and before that. */
  private noteWritten(): void {
    const { running, written } = this
    if (!running?.isIn || !this.header) return
    for (const { from, bytes } of written)
      if (this.guest.holds(from, bytes)) running.turns.note(from, bytes)
  }
  private writtenBy({ writes }: Crossing, args: readonly number[]): readonly Range[] {
    if (writes) return writes(args, this.guest)
    const mapped = this.header?.mapped
    return mapped ? [mapped] : []
  }

  // Mapping

  private readonly mapping = crossingOf(importOf(MMAP_SHARED))
  private maps(args: readonly number[]): number {
    const [operation, copy, capacity] = [args[OPERATION]!, args[COPY]!, args[CAPACITY]!]
    if (operation === Operation.Sync) return 0
    if (operation === Operation.Map && capacity === 0) return 0
    const errno = this.host.beforeMapping(this.seat.proc)
    if (errno !== 0) return errno
    if (capacity > 0 && this.guest.holds(copy, capacity)) this.header?.widen(copy, capacity)
    return 0
  }
  /** Nothing is mapped any more, so the program's instructions need no host. */
  private unmapped(): void {
    if (!this.host.kernel.hasThreads(this.seat.proc.slot)) this.header?.clear()
  }

  /** For `mapping_work`, which stays in the turn in which it began. */
  *working(): Steps<WorkingThread | number> {
    const running = this.now()
    const { turns } = running
    const failure = yield* running.loaded()
    if (failure !== undefined) return failure instanceof RangeError ? ENOMEM : EIO
    return {
      before: () => turns.before(),
      fill: (range, file) => turns.fill(range, file),
    }
  }

  /** The import `spec` goes on in the same turn after it has waited. */
  staying(spec: BlockingImport): BlockingImport {
    return {
      ...spec,
      interrupted: (a, b, c, d, e) => {
        this.stays = false
        return spec.interrupted(a, b, c, d, e)
      },
      call: (a, b, c, d, e) => {
        this.stays = false
        const answer = this.ending(() => spec.call(a, b, c, d, e))
        this.stays = answer === BLOCK
        // What is written after this belongs to the turn that it has left behind.
        if (!this.stays) this.noteWritten()
        return answer
      },
    }
  }

  // Sleeping

  /**
   * `work` of a call of `p`, such as its sleep, or a copy of its memory. All that the thread has stored is in the files before that. It
   * can't store meanwhile, so nobody has to wait for it. The work is left out when somebody has ended `p` before.
   */
  async outside(p: Task, work: Sleep, asleep: Asleep): Promise<void> {
    const { running } = this
    const { isOver } = asleep
    if (!running?.isIn || this.stays) return work(p)
    if (!running.isPublished && this.hasMaps(running)) {
      const bringBack = putAside(this.host, p)
      const steps = this.publishes(running)
      if (!(await this.ends(finishedAsleep(this.host, p, steps, asleep)))) return
      bringBack()
    }
    // Another thread can have torn the memory since the call began.
    this.ending(() => running.leave())
    await work(p)
    if (isOver(p)) return this.drop(running)
    const steps = this.comesIn(running)
    if (await this.ends(finishedAsleep(this.host, p, steps, asleep))) this.noteWritten()
  }
  private *comesIn(running: Running): Steps<void, Pause> {
    yield* running.enter()
    // The next look of a wait may be at another file.
    yield* running.waiting(this.canWaitAt(running, this.waitsAt))
  }
  private ends<T>(work: Promise<T>): Promise<T> {
    return work.catch((error: unknown) => this.end(error))
  }

  // Exchanges

  /** Undefined while the kernel itself calls a function of the program, which maps nothing. */
  private inside(): Running | undefined {
    return this.running?.isIn ? this.running : undefined
  }
  private now(): Running {
    const running = this.inside()
    if (!running) throw new Error("Nobody runs in this program")
    return running
  }
  /** 0, or `SLOW` when `wait` has to go on with it. */
  private run(steps: Steps<void, Pause>): number {
    const pending: Pending = { steps, wait: undefined }
    this.advance(pending)
    if (!pending.wait) return 0
    this.pending = pending
    return SLOW
  }
  private advance(pending: Pending): void {
    this.pending = undefined
    const step = this.ending(() => pending.steps.next())
    pending.wait = step.done ? undefined : step.value
    if (pending.wait) this.pending = pending
  }
  private ending<T>(work: () => T): T {
    try {
      return work()
    } catch (error) {
      return this.end(error)
    }
  }
  /** Nothing that a program catches may let it go on with half an exchange. */
  private end(error: unknown): never {
    const signal = error instanceof Missing ? Signal.KILL : this.host.signalOf(error)
    if (signal === undefined) throw error
    this.seat.proc.over ??= signaled(signal)
    throw LEAVE
  }
}

function heldOnlyToRead(buffer: SharedArrayBuffer) {
  return {
    buffer,
    brings: 0n,
    raise: (): never => {
      throw new Error("Filling a copy changes no file")
    },
  }
}
/** What the call has said about its own sleep, which comes after another one. */
function putAside({ kernel }: EntryHost, p: Task): () => void {
  const { parkedAt } = kernel
  const { deadline, forChild, yielding, needsRoom } = p
  // One that only gives way does so afterwards, and one that waits for memory waits for it then.
  p.yielding = false
  p.needsRoom = ForRoom.NO
  return () => {
    kernel.parkedAt = parkedAt
    p.yielding = yielding
    p.deadline = deadline
    p.forChild = forChild
    p.needsRoom = needsRoom
  }
}
function importOf(key: string): GuestImport {
  const [module, name] = key.split(".") as [string, string]
  return { module, name }
}
