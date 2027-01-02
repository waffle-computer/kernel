/**
 * The calls, handlers and sleeps of one program that can map files, with an exchange around each. The host says who runs in
 * it, with `begin`, before the first store. From there to `leave` the thread counts as one that can store, except while it
 * sleeps in a call.
 */
import { EIO, ENOMEM } from "../../../core/control/errno.ts"
import type { Guest } from "../../abi/guest.ts"
import type { BlockingImport, Placement, Seat } from "../../abi/placement.ts"
import { BLOCK } from "../../abi/calls.ts"
import { SLOW } from "../../abi/gate.ts"
import { LEAVE } from "../../abi/trap.ts"
import { Signal } from "../../abi/wire.ts"
import { NONE, signaled } from "../../tables/layout.ts"
import { ForRoom, type Task } from "../../worker/task/task.ts"
import type { MappingRange, Workspace } from "../exchange/thread.ts"
import type { EntryHost, Pause, Steps, WorkingThread } from "./contract.ts"
import type { Crossing, Range } from "./crossings.ts"
import { LazyExchange } from "./lazy.ts"
import { NO_ROOM } from "./notes.ts"
import { Missing, Running } from "./running.ts"
import { type EntryImage, InstanceEntry, Special } from "./instance-entry.ts"
import type { OperationWait } from "../work/waiting.ts"
import { finished, finishedAsleep, type Pending } from "./waiting.ts"

/** Those of crates/kernel/abi/src/mappings.rs that may change no mapping. A map without a place only asks how much it takes. */
enum Operation {
  Map = 1,
  Sync = 5,
}
/** The i32 arguments of `mmap_shared`. */
const [OPERATION, COPY, CAPACITY] = [0, 6, 8]
/** Among the i32 arguments of the two waits. */
const [ADDRESS, OFFSET32, OFFSET64] = [0, 2, 1]
/** The byte that a wait looks at. Undefined for any other call. */
function waitedFor(index: number, args: readonly number[]): number | undefined {
  if (index === Special.Wait32) return args[ADDRESS]! + args[OFFSET32]!
  if (index === Special.Wait64) return args[ADDRESS]! + args[OFFSET64]!
  return undefined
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
  private running: Running | undefined
  /** An exchange or `mapping_work` waits inside of a call. The thread is in meanwhile, and runs nothing. */
  private stays = false
  pending: Pending | undefined
  /** The address that the program waits at, if that can be mapped. */
  private waitsAt: number | undefined
  /** The same of the call that a handler has interrupted. */
  private waitedAt: number | undefined
  /** Where the call that is made now may write. */
  private written: readonly Range[] = []
  value = 0n
  operation: OperationWait | undefined
  private readonly instance: InstanceEntry<ProgramEntry>

  constructor(
    private readonly host: EntryHost,
    private readonly seat: Seat<Task>,
    private readonly guest: Guest,
    placement: Pick<Placement<Task>, "blocking"> | InstanceEntry<ProgramEntry>,
  ) {
    this.instance =
      placement instanceof InstanceEntry
        ? placement
        : new InstanceEntry(this, host, seat, guest, placement)
  }

  thread(seat: Seat<Task>): ProgramEntry {
    return new ProgramEntry(this.host, seat, this.guest, this.instance)
  }
  select(): void {
    this.instance.select(this)
  }
  get current(): ProgramEntry {
    return this.instance.current
  }
  surround(...args: Parameters<InstanceEntry<ProgramEntry>["surround"]>): WebAssembly.ImportValue {
    return this.instance.surround(...args)
  }
  aroundPause(pause: WebAssembly.ImportValue): WebAssembly.ImportValue {
    return this.instance.aroundPause(pause)
  }
  aroundHandlers(dispatch: () => number): () => number {
    return this.instance.aroundHandlers(dispatch)
  }
  connect(image: EntryImage): void {
    this.instance.connect(image)
  }

  putAside(): () => void {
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
  }
  leftHandler(): void {
    this.written = []
    this.waitsAt = undefined
    this.running?.publishes(false)
  }

  /** `proc` is the next one that runs here. */
  begin(proc: Task): EnteredThread {
    const {
      host,
      guest,
      instance: { header },
    } = this
    const memory = host.kernel.memoryOf(proc.slot)
    if (!this.instance.image || memory === NONE)
      throw new Error("A program without a shared memory")
    const { store_notes, note_turn } = this.instance.image.exports
    const program = store_notes && note_turn && { store_notes, note_turn }
    const caller = host.caller(proc.slot)
    if (!host.kernel.hasThreads(proc.slot)) this.instance.rooms?.empty()
    const roomOf = (): Workspace => {
      this.seat.enter?.()
      return this.roomFor(running)
    }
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
    this.instance.mapsAt.value = host.maps.at(memory)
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
          await finished(this.host, running.start(), this.seat.enter)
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
        return finished(this.host, running.waiting(turns.before()), this.seat.enter)
      },
      leave: () => {
        this.drop(running)
        running.leave()
      },
      fill: (_part, range, buffer) => {
        this.seat.enter?.()
        turns.fill(range, heldOnlyToRead(buffer))
      },
    }
  }
  /** Before somebody fills copies for a thread that has not started. */
  readyToFill(): Promise<void> {
    const { running } = this
    return running && this.hasMaps(running) ? running.exchange.ready() : Promise.resolve()
  }
  private forget(): void {
    this.stays = false
    this.operation = undefined
    this.pending = undefined
    this.waitsAt = undefined
    this.waitedAt = undefined
    this.written = []
  }

  private roomFor(running: Running): Workspace {
    const { store_notes, note_turn } = this.instance.image!.exports
    if (!this.instance.rooms || !store_notes || !note_turn)
      return { room: this.instance.ownRoom!.take() }
    // An earlier try can have failed after this.
    if (running.room === NO_ROOM) running.room = this.instance.rooms.take()
    return { program: { store_notes, note_turn }, room: running.room }
  }
  /** It won't run here any more. */
  private drop(running: Running): void {
    running.exchange.leave()
    if (running.room !== NO_ROOM) this.instance.rooms!.give(running.room)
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
  goesOut(index: number, given: readonly number[]): number {
    const running = this.inside()
    if (!running) return 0
    if (index === Special.Handler) return this.run(this.handlerBegins(running))
    const crossing = this.instance.crossings[index - Special.COUNT]
    const args = given.map((value) => value >>> 0)
    const isMapping = crossing === this.instance.mapping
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
  comesBack(index: number): number {
    const running = this.inside()
    if (!running) return 0
    if (index === Special.Handler) return this.handlerEnds(running)
    this.written = []
    this.waitsAt = undefined
    running.publishes(false)
    if (this.hasMaps(running)) return this.run(running.waiting(running.turns.after()))
    if (this.instance.crossings[index - Special.COUNT] === this.instance.mapping) this.unmapped()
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
    return !exchange.isReady && this.instance.header !== undefined && this.written.length > 0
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
    if (this.instance.image!.isCaptured()) return 0
    running.publishes(true)
    return this.hasMaps(running) ? this.run(this.publishes(running, this.waitedAt)) : 0
  }

  atomic(op: number, at: number, first: bigint, second: bigint): number {
    return this.run(this.instruction(op, at, first, second))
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
    if (!running?.isIn || !this.instance.header) return
    for (const { from, bytes } of written)
      if (this.guest.holds(from, bytes)) running.turns.note(from, bytes)
  }
  private writtenBy({ writes }: Crossing, args: readonly number[]): readonly Range[] {
    if (writes) return writes(args, this.guest)
    const mapped = this.instance.header?.mapped
    return mapped ? [mapped] : []
  }

  // Mapping

  private maps(args: readonly number[]): number {
    const [operation, copy, capacity] = [args[OPERATION]!, args[COPY]!, args[CAPACITY]!]
    if (operation === Operation.Sync) return 0
    if (operation === Operation.Map && capacity === 0) return 0
    const errno = this.host.beforeMapping(this.seat.proc)
    if (errno !== 0) return errno
    if (capacity > 0 && this.guest.holds(copy, capacity))
      this.instance.header?.widen(copy, capacity)
    return 0
  }
  /** Nothing is mapped any more, so the program's instructions need no host. */
  private unmapped(): void {
    if (!this.host.kernel.hasThreads(this.seat.proc.slot)) this.instance.header?.clear()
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
        this.current.stays = false
        return spec.interrupted(a, b, c, d, e)
      },
      call: (a, b, c, d, e) => {
        const { current } = this
        current.stays = false
        const answer = current.ending(current.seat.proc, () => spec.call(a, b, c, d, e))
        current.stays = answer === BLOCK
        // What is written after this belongs to the turn that it has left behind.
        if (!current.stays) current.noteWritten()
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
      if (!(await this.ends(p, finishedAsleep(this.host, p, steps, asleep, this.seat.enter))))
        return
      this.seat.enter?.()
      bringBack()
    }
    // Another thread can have torn the memory since the call began.
    this.ending(p, () => running.leave())
    await work(p)
    this.seat.enter?.()
    if (isOver(p)) return this.drop(running)
    const steps = this.comesIn(running)
    if (await this.ends(p, finishedAsleep(this.host, p, steps, asleep, this.seat.enter))) {
      this.seat.enter?.()
      this.noteWritten()
    }
  }
  private *comesIn(running: Running): Steps<void, Pause> {
    yield* running.enter()
    // The next look of a wait may be at another file.
    yield* running.waiting(this.canWaitAt(running, this.waitsAt))
  }
  private ends<T>(p: Task, work: Promise<T>): Promise<T> {
    return work.catch((error: unknown) => this.end(p, error))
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
    return pending.wait ? SLOW : 0
  }
  advance(pending: Pending): void {
    this.pending = undefined
    const step = this.ending(this.seat.proc, () => pending.steps.next())
    pending.wait = step.done ? undefined : step.value
    if (pending.wait) this.pending = pending
  }
  private ending<T>(p: Task, work: () => T): T {
    try {
      return work()
    } catch (error) {
      return this.end(p, error)
    }
  }
  /** Nothing that a program catches may let it go on with half an exchange. */
  private end(p: Task, error: unknown): never {
    const signal = error instanceof Missing ? Signal.KILL : this.host.signalOf(error)
    if (signal === undefined) throw error
    p.over ??= signaled(signal)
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
