/**
 * The calls of programs behind lanes that the core in Rust makes. It can work on a Wasm memory only, and the window of a lane is
 * none. So there is some room behind the kernel's tables, as large as a window and one for all lanes. What a call names is copied
 * there, to the place that it has in the window, and what the call answers is copied back. The bytes of files and pipes go straight
 * between the window and the Worker's stage.
 *
 * The small module that works on the room is one instance for all lanes. It never looks outside the room, whatever a program has
 * written into its window, see `crates/kernel/bridge/src/program.rs`.
 *
 * Only the Worker that answers lanes writes there, and nobody relies on what is there already: each call puts in all that it
 * names. Between a wait and the rest of its call others use the room, so the call puts everything in once more.
 *
 * A call is made as a plain one first, because a stack that can wait costs a part of what a short call takes. When it has to wait,
 * it is made again on such a stack. Most have done nothing by then. One that has, such as the `open` of a FIFO or a write that has to
 * be saved, tells the next try, which goes on behind that.
 * A short read or write has nothing to remember while it waits, so it waits without a stack and is made again after that: in WebKit
 * such a stack takes as long as all the rest of a read.
 */
import { ofShared, ofWall } from "../../store/clock.ts"
import { BLOCK, GONE } from "../abi/calls.ts"
import { returning, SLOW } from "../abi/gate.ts"
import {
  type BlockingImport,
  Jspi,
  Restart,
  type Seat,
  type SeldomWaits,
  type Waits,
} from "../abi/placement.ts"
import { LEAVE } from "../abi/trap.ts"
import { EINTR, MOST_PIECES } from "../abi/wire.ts"
import type { WorkerCalls } from "../worker/task/binding.ts"
import { PIPE_BUF } from "../tables/layout.ts"
import type { Task } from "../worker/task/task.ts"
import type { WindowGuest } from "../lane/window-guest.ts"
import { WINDOW_BYTES } from "../lane/layout.ts"
import {
  type Args,
  type Bytes,
  bytesOf,
  type Copies,
  copiesOf,
  copyIn,
  copyOut,
  unsigned,
} from "../lane/room.ts"
import { SHAPES } from "../lane/shapes.ts"
import { type Imports, linked, offeredBy, type RustCore } from "./core.ts"
import { handles } from "../abi/handling.ts"
import type { FileParts } from "../shared-memory/entry/contract.ts"
import { Answer } from "./shared-numbers.ts"
import { laneRoomOf } from "./tables.ts"
import { fileWait, handlerCheck, seeToAlarm } from "./waits.ts"

/** An import of a program, called for its lane. */
export type LaneImport = (...args: Args) => number
type WaitingImport = (...args: Args) => Promise<number>

/** How the caller hears of an answer that comes later. An import can only return a number. */
export interface Later {
  /** What the import returns meanwhile. */
  note(answer: Promise<number>): number
  /** What the import that has just returned has noted. */
  take(): Promise<number> | undefined
}
/** One program. */
interface Lane {
  readonly seat: Seat<Task>
  readonly window: Bytes
  /** The window too, and what the program has sent ahead of a call. */
  readonly guest: WindowGuest
  /** Runs the handlers that are due, waits while the program is stopped, and throws when it has ended. */
  readonly called: BlockingImport
  /** Waits for a part of a file that somebody has mapped. */
  readonly part: BlockingImport
  /** The same for a call that is over, with its result as the argument. The program gets that before its handlers run. */
  readonly ends: BlockingImport
}
/** A call that the module offers. */
interface Offered {
  readonly copies: Copies
  /** Whether it is made on a stack that can wait from the start. */
  readonly isLong: (args: Args) => boolean
  /** Without a time limit it remembers nothing of a wait, so it can as well begin anew. */
  readonly beginsAnew: boolean
  /** It asks which files are ready. Some get ready at a time, and nobody wakes the program then. */
  readonly asksFiles: boolean
  readonly plain: LaneImport
  /** The same on a stack that can wait. Firefox takes a quarter of a millisecond to make one, so that is done when it is needed. */
  waiting: WaitingImport | undefined
}
interface FirstWait {
  readonly seldom: SeldomWaits
  /** How often somebody had woken the program when there was nothing for the call yet. */
  readonly seen: number
}
/** One call of a program, from its arguments to its answer. */
interface Call {
  readonly lane: Lane
  readonly made: Offered
  readonly args: Args
  /** It is on a stack that can wait. */
  readonly mayWait: boolean
  /** It is not, and would have to wait. What it answers means nothing then. */
  hasToWait: boolean
  /** Then it begins anew after this wait. */
  first: FirstWait | undefined
  /** When it is over, there is something for `Lane.called`. */
  isCalled: boolean
  /** What its last wait came to. */
  errno: number
  /** What the plain try has done already, as the module says it, or 0. */
  done: number
  /** Whether the program has left alone the signals that are due. All tries of a call have the same. */
  readonly left: { isLeft: boolean }
}

const PIECE_BYTES = 8
const WAIT_SIGNATURE = "idii"
const PART_SIGNATURE = "ii"
/** `fd_read` and the others that move bytes have a list of pieces as their second argument. */
const LIST = 1
const MOVES: ReadonlySet<string> = new Set(["fd_read", "fd_write", "fd_pread", "fd_pwrite"])
/** These wait nearly always, or do a part before they wait. */
const WAITS: ReadonlySet<string> = new Set([
  "fd_datasync",
  "fd_allocate",
  "memfd_create",
  "fd_filestat_set_size",
  "fd_sync",
  "path_truncate",
  "sync",
])
/** `recvmsg` has so many. */
const MOST_ARGS = 11
const ANEW: ReadonlySet<string> = new Set([
  "accept4",
  "fd_read",
  "fd_write",
  "recv",
  "recvfrom",
  "recvmsg",
])
const ASKS: ReadonlySet<string> = new Set(["poll_oneoff", "ppoll"])
const interrupted = (): number => EINTR
const as = (call: unknown): WebAssembly.ImportValue => call as WebAssembly.ImportValue
/** The engine takes longer to pass a list on than numbers. A function in Wasm does not look at those that it has no name for. */
const passed = (call: LaneImport, a: Args): number =>
  call(a[0]!, a[1]!, a[2]!, a[3]!, a[4]!, a[5]!, a[6]!, a[7]!, a[8]!, a[9]!, a[10]!)
const endCheck = (seat: Seat<Task>, calls: WorkerCalls): BlockingImport => ({
  arity: 1,
  restart: Restart.NOINTR,
  interrupted,
  call: (result) => (calls.gone(seat.proc) ? GONE : result),
})
const newCall = (lane: Lane, made: Offered, args: Args, left = { isLeft: false }): Call => ({
  lane,
  made,
  args,
  mayWait: false,
  hasToWait: false,
  first: undefined,
  isCalled: false,
  errno: 0,
  done: 0,
  left,
})

export class LaneCore {
  private readonly room: Bytes
  private readonly view: DataView
  private readonly offered: ReadonlyMap<string, Offered>
  private readonly current: WebAssembly.Global<"i32">
  private readonly apart: WebAssembly.Global<"i32">
  /** When something that the last `poll` of a caller asked about may be ready by itself, on the shared clock. */
  private readonly soonest: LaneImport
  /** What these two have. Setting them leaves the engine's fast path. */
  private caller = 0
  private isApart = false
  /** Whose call the module makes. While a call waits, this is another one. */
  private now!: Call
  /** What the suspending function does next. */
  private handed!: () => Promise<Call>

  /** `waits` is how a program of this Worker waits. */
  constructor(
    private readonly core: RustCore,
    module: WebAssembly.Module,
    private readonly calls: WorkerCalls,
    private readonly waits: Waits<Task>,
    private readonly later: Later,
    private readonly files: FileParts,
  ) {
    const { tables, workers } = core.modules
    const start = laneRoomOf(core.around.at, workers)
    this.room = bytesOf(tables.buffer, start)
    this.room.bytes.fill(0)
    this.view = new DataView(tables.buffer, start, WINDOW_BYTES)
    this.soonest = core.kernel.look_at as LaneImport
    const offered = offeredBy(module)
    const exports = linked(module, {
      program: { memory: tables },
      room: { start },
      kernel: core.kernel,
      stage: this.stage(),
      host: this.host(),
      // The host answers such a call when the module is through with it.
      slow: Object.fromEntries(offered.map(({ whole }) => [whole, as(() => Answer.NOT_HERE)])),
    })
    const { current, apart } = exports
    // A module that wants nothing links with anything.
    if (!(current instanceof WebAssembly.Global && apart instanceof WebAssembly.Global))
      throw new WebAssembly.LinkError("the module has no calls for programs behind lanes")
    this.current = current as WebAssembly.Global<"i32">
    this.apart = apart as WebAssembly.Global<"i32">
    this.offered = new Map(
      offered.flatMap(({ whole, name }): [string, Offered][] => {
        const shape = SHAPES.get(whole)
        if (!shape) return []
        const plain = exports[whole] as LaneImport
        if (plain.length > MOST_ARGS) throw new Error(`${whole} has too many arguments`)
        const made: Offered = {
          copies: copiesOf(whole, shape),
          isLong: this.isLong(name),
          beginsAnew: ANEW.has(name),
          asksFiles: ASKS.has(name),
          plain,
          waiting: undefined,
        }
        return [[whole, made]]
      }),
    )
  }

  /** Puts the calls that the module has into the imports of a program. The ones that were there make what it leaves to them. */
  join(imports: WebAssembly.Imports, seat: Seat<Task>, guest: WindowGuest): void {
    const { calls } = this
    const lane: Lane = {
      seat,
      window: bytesOf(guest.memory.buffer, 0),
      guest,
      called: handlerCheck(seat, calls),
      part: fileWait(seat, this.files),
      ends: endCheck(seat, calls),
    }
    seat.notes.push({
      // As for other programs: the calls of a handler use files of their own.
      putAside() {
        calls.kernel.releaseFiles(seat.proc.slot)
        return guest.putAside()
      },
      // A wait for a mapped part can end before the write does. LaneHost.done
      // releases its staged bytes on return, and a jump out of a handler releases them here.
      forget() {},
      leave: () => guest.forget(),
    })
    for (const [module, all] of Object.entries(imports as Imports))
      for (const [name, slow] of Object.entries(all)) {
        const made = this.offered.get(`${module}.${name}`)
        if (made)
          all[name] = as((...args: Args) => this.answer(lane, made, slow as LaneImport, args))
      }
  }

  // A call

  private answer(lane: Lane, made: Offered, slow: LaneImport, args: Args): number {
    const answer = this.make(lane, made, slow, args)
    return typeof answer === "number" ? answer : this.later.note(answer)
  }
  private make(
    lane: Lane,
    made: Offered,
    slow: LaneImport,
    args: Args,
    left?: Call["left"],
  ): number | Promise<number> {
    const call = newCall(lane, made, args, left)
    this.enter(call)
    if (made.isLong(args)) return this.makeWaiting(call, slow)
    const result = passed(made.plain, args)
    this.over(result)
    // Whoever serves the lane rings for the program then.
    if (made.asksFiles) this.calls.kernel.soonest = this.soonest(this.caller)
    if (!call.hasToWait) return this.end(call, slow, result)
    return call.first ? this.makeAnew(call, call.first, slow) : this.makeWaiting(call, slow)
  }
  /** What is left of a call that the module is through with. */
  private end(
    { lane, args, isCalled }: Call,
    slow: LaneImport,
    result: number,
  ): number | Promise<number> {
    if (result === Answer.NOT_HERE) {
      const now = slow(...args)
      return this.later.take() ?? now
    }
    if (!isCalled) return result
    return this.waits.whole(lane.seat, lane.ends, result, 0, 0, 0, 0)
  }
  private async makeAnew(
    { lane, made, args, left }: Call,
    { seldom, seen }: FirstWait,
    slow: LaneImport,
  ): Promise<number> {
    this.waitsFor(lane, seen, Infinity, false)
    const came = await this.waits.again(lane.seat, seldom)
    return came === BLOCK ? this.make(lane, made, slow, args, left) : came
  }
  /** From the start. The module goes on behind what is done. */
  private async makeWaiting(plain: Call, slow: LaneImport): Promise<number> {
    const { lane, made, args, done, left } = plain
    const call = { ...newCall(lane, made, args, left), mayWait: true, done }
    made.waiting ??= Jspi.promising(made.plain) as WaitingImport
    this.enter(call)
    return this.end(call, slow, await made.waiting(...args))
  }
  /** The module goes on with this call and nothing else until it waits or is over. */
  private enter(call: Call): void {
    const { lane, made, args } = call
    this.now = call
    if (call.mayWait !== this.isApart) {
      this.isApart = call.mayWait
      this.apart.value = Number(this.isApart)
    }
    const caller = this.core.caller(lane.seat.proc.slot)
    if (caller !== this.caller) this.current.value = this.caller = caller
    copyIn(made.copies, lane.window, this.room, args)
  }
  /** The module has told all that it will. For a call that may wait it says so itself, before others use the room. */
  private over(result: number): void {
    const { lane, made, args, hasToWait } = this.now
    if (hasToWait || result === Answer.NOT_HERE) return
    copyOut(made.copies, this.room, lane.window, args, result)
  }
  private isLong(name: string): Offered["isLong"] {
    if (WAITS.has(name)) return () => true
    return MOVES.has(name) ? (args) => this.total(args) > PIPE_BUF : () => false
  }
  /** How many bytes the list in the room has. The module refuses one that does not end there. */
  private total(args: Args): number {
    const { view } = this
    const at = unsigned(args, LIST)
    const count = unsigned(args, LIST + 1)
    if (count > MOST_PIECES || at + count * PIECE_BYTES > view.byteLength) return 0
    let sum = 0
    for (let i = 0; i < count; i++)
      sum += view.getUint32(at + i * PIECE_BYTES + PIECE_BYTES / 2, true)
    return sum
  }

  // What the module needs JavaScript for

  /**
   * The module has looked that these addresses are in the window or behind it. Only here is it known what the program has sent ahead.
   * One that names more than that has no code of ours at its end of the lane, and it ends.
   */
  private stage(): Imports[string] {
    const { stage, staged, held } = this.core
    const partOf = (from: number, bytes: number): Uint8Array => {
      const part = this.now.lane.guest.part(from >>> 0, bytes >>> 0)
      if (!part) throw new RangeError("these bytes are not here")
      return part
    }
    return {
      fill: as((from: number, offset: number, bytes: number) =>
        stage.set(partOf(from, bytes), offset),
      ),
      empty: as((offset: number, to: number, bytes: number) =>
        partOf(to, bytes).set(staged.of(offset, bytes)),
      ),
      pour: as((from: number, bytes: number) => held.add(partOf(from, bytes))),
    }
  }
  private host(): Imports[string] {
    const { core, calls, files } = this
    const suspend = as(new Jspi.Suspending(() => this.handed()))
    const wait = (restart: Restart): WebAssembly.ImportValue => {
      const first = (seen: number, until: number, isForChild: number): number => {
        const seldom = { restart, interrupted, left: this.now.left }
        return this.beginWait(seldom, seen, until, isForChild !== 0)
      }
      return returning(WAIT_SIGNATURE, as(first), suspend, this.goOn)
    }
    return {
      wait: wait(Restart.SYS),
      wait_once: wait(Restart.NOHAND),
      wait_on: wait(Restart.DISK),
      file_need: as(files.need),
      file_take: as(files.take),
      file_finish: as(files.finish),
      file_wait: returning(
        PART_SIGNATURE,
        as((caller: number, part: number) => this.beginPart(caller, part)),
        suspend,
        this.goOn,
      ),
      may_sleep: as(() => (this.now.mayWait ? 1 : 0)),
      before_mask: returning(
        "",
        as(() => this.beforeMask()),
        suspend,
        this.goOn,
      ),
      called: as(() => {
        this.now.isCalled = true
        return 0
      }),
      over: as((result: number) => this.over(result)),
      hands_on: as((done: number) => {
        const { now } = this
        if (now.mayWait) return 0
        now.hasToWait = true
        now.done = done
        return 1
      }),
      done_before: as(() => {
        const { done } = this.now
        this.now.done = 0
        return done
      }),
      now: as(() => performance.now()),
      told: as(() => core.toldHere()),
      of_shared: as(ofShared),
      of_wall: as(ofWall),
      wait_for_lock: as(() => core.around.awaitLock()),
      alarm_is_set: as(() => seeToAlarm(calls, this.now.lane.seat.proc)),
      handles: as((signal: number) => handles(this.now.lane.seat.proc, signal)),
      // The signal waits by then, so `called` runs its handler.
      broken_pipe: as(() => {
        const result = calls.brokenPipe(this.now.lane.seat.proc)
        if (result === GONE) throw LEAVE
        return -result
      }),
    }
  }

  // Waiting

  /** A handler can make calls of its own. Refill the shared room on the original stack in goOn. */
  private beforeMask(): number {
    const call = this.now
    const { seat, called } = call.lane
    this.handed = async () => {
      call.errno = await this.waits.whole(seat, called, 0, 0, 0, 0, 0)
      return call
    }
    return SLOW
  }
  private beginWait(seldom: SeldomWaits, seen: number, until: number, isForChild: boolean): number {
    const { now } = this
    if (!now.mayWait) {
      now.hasToWait = true
      const isPlain = until === Infinity && seldom.restart === Restart.SYS
      if (now.made.beginsAnew && isPlain) now.first = { seldom, seen }
      return EINTR
    }
    this.waitsFor(now.lane, seen, until, isForChild)
    this.handed = () => this.wait(now, seldom)
    return SLOW
  }
  /** No handler runs meanwhile, see `fileWait`. */
  private beginPart(caller: number, part: number): number {
    const call = this.now
    if (!call.mayWait) {
      call.hasToWait = true
      return EINTR
    }
    this.handed = async () => {
      const { seat, part: wait } = call.lane
      call.errno = await this.waits.whole(seat, wait, caller, part, 0, 0, 0)
      return call
    }
    return SLOW
  }
  /** For the wait that begins next. */
  private waitsFor({ seat }: Lane, seen: number, until: number, isForChild: boolean): void {
    this.calls.kernel.parkedAt = seen
    seat.proc.deadline = until
    seat.proc.forChild = isForChild
  }
  private async wait(call: Call, seldom: SeldomWaits): Promise<Call> {
    const came = await this.waits.again(call.lane.seat, seldom)
    call.errno = came === BLOCK ? 0 : came
    return call
  }
  /** On the stack of the call again. */
  private readonly goOn = (call: Call): number => {
    this.enter(call)
    return call.errno
  }
}
