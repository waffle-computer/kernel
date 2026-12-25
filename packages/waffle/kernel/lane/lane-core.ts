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
 * it has done nothing by then and is made again on such a stack. Only the `open` of a FIFO has done its first half, and hands that on.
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
import { type CombinedCalls, PIPE_BUF, type RustCore, type Task } from "../core.ts"
import { type Imports, offeredBy } from "../core/core.ts"
import { Answer } from "../core/shared-numbers.ts"
import { laneRoomOf } from "../core/tables.ts"
import { WINDOW_BYTES } from "./layout.ts"
import { Kind, type Part, SHAPES } from "./shapes.ts"

export type Args = readonly (number | bigint)[]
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
  readonly window: Uint8Array
  /** Runs the handlers that are due, waits while the program is stopped, and throws when it has ended. */
  readonly called: BlockingImport
}
/** A call that the module offers. */
interface Offered {
  /** What a call names that is copied into the room, and what is copied back. */
  readonly names: readonly Part[]
  readonly tells: readonly Part[]
  /** Whether it is made on a stack that can wait from the start. */
  readonly isLong: (args: Args) => boolean
  readonly plain: LaneImport
  /** The same on a stack that can wait. Firefox takes a quarter of a millisecond to make one, so that is done when it is needed. */
  waiting: WaitingImport | undefined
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
  /** When it is over, there is something for `Lane.called`. */
  isCalled: boolean
  /** What its last wait came to. */
  errno: number
  /** The FIFO that the plain try has opened, as the module says it, or 0. */
  half: number
}

const PIECE_BYTES = 8
const WAIT_SIGNATURE = "idi"
/** `fd_read` and the others that move bytes have a list of pieces as their second argument. */
const LIST = 1
const MOVES: ReadonlySet<string> = new Set(["fd_read", "fd_write", "fd_pread", "fd_pwrite"])
/** These wait nearly always, or do a part before they wait. */
const WAITS: ReadonlySet<string> = new Set([
  "fd_datasync",
  "fd_filestat_set_size",
  "fd_sync",
  "sync",
])
const TELLS: ReadonlySet<Kind> = new Set([Kind.Fixed, Kind.Output])
const NAMES: ReadonlySet<Kind> = new Set([Kind.Fixed, Kind.Output, Kind.Input])
const PAIRS: ReadonlySet<Kind> = new Set([Kind.Input, Kind.Output])

const interrupted = (): number => EINTR
const as = (call: unknown): WebAssembly.ImportValue => call as WebAssembly.ImportValue
const unsigned = (args: Args, i: number): number => (args[i] as number) >>> 0
/** Copies what these arguments lead to. What is not inside is left out, and the module refuses such a call. */
function copy(from: Uint8Array, to: Uint8Array, parts: readonly Part[], args: Args): void {
  for (const { kind, at: i, bytes } of parts) {
    const at = unsigned(args, i)
    const length = PAIRS.has(kind) ? unsigned(args, i + 1) * bytes : bytes
    const named = from.subarray(at, at + length)
    if (named.length > 0) to.set(named, at)
  }
}

const newCall = (lane: Lane, made: Offered, args: Args): Call => ({
  lane,
  made,
  args,
  mayWait: false,
  hasToWait: false,
  isCalled: false,
  errno: 0,
  half: 0,
})

export class LaneCore {
  private readonly room: Uint8Array
  private readonly view: DataView
  private readonly offered: ReadonlyMap<string, Offered>
  private readonly current: WebAssembly.Global<"i32">
  /** Whose call the module makes. While a call waits, this is another one. */
  private now!: Call
  /** What the suspending function does next. */
  private handed!: () => Promise<Call>

  /** `waits` is how a program of this Worker waits. */
  constructor(
    private readonly core: RustCore,
    module: WebAssembly.Module,
    private readonly calls: CombinedCalls,
    private readonly waits: Waits<Task>,
    private readonly later: Later,
  ) {
    const { tables } = core.modules
    const start = laneRoomOf(core.around.at)
    // It throws when not all of the room is in the memory.
    this.room = new Uint8Array(tables.buffer, start, WINDOW_BYTES).fill(0)
    this.view = new DataView(tables.buffer, start, WINDOW_BYTES)
    const offered = offeredBy(module)
    const { exports } = new WebAssembly.Instance(module, {
      program: { memory: tables },
      room: { start },
      kernel: core.kernel,
      stage: this.stage(),
      host: this.host(),
      // TypeScript makes such a call when the module is through with it.
      slow: Object.fromEntries(offered.map(({ whole }) => [whole, as(() => Answer.NOT_HERE)])),
    })
    this.current = exports.current as WebAssembly.Global<"i32">
    this.offered = new Map(
      offered.flatMap(({ whole, name }): [string, Offered][] => {
        const shape = SHAPES.get(whole)
        if (!shape) return []
        const names = shape.parts.filter(({ kind }) => NAMES.has(kind))
        const tells = names.filter(({ kind }) => TELLS.has(kind))
        const plain = exports[whole] as LaneImport
        return [[whole, { names, tells, isLong: this.isLong(name), plain, waiting: undefined }]]
      }),
    )
  }

  /** Puts the calls that the module has into the imports of a program. The ones that were there make what it leaves to them. */
  join(imports: WebAssembly.Imports, seat: Seat<Task>, window: SharedArrayBuffer): void {
    const { calls } = this
    const lane: Lane = {
      seat,
      window: new Uint8Array(window),
      called: {
        arity: 0,
        restart: Restart.NOINTR,
        interrupted,
        call: () => (calls.gone(seat.proc) ? GONE : 0),
      },
    }
    seat.notes.push({
      // As for other programs: the calls of a handler use files of their own.
      putAside() {
        calls.kernel.releaseFiles(seat.proc.slot)
        return () => {}
      },
      forget() {},
    })
    for (const [module, all] of Object.entries(imports as Imports))
      for (const [name, slow] of Object.entries(all)) {
        const made = this.offered.get(`${module}.${name}`)
        if (made) all[name] = as((...args: Args) => this.make(lane, made, slow as LaneImport, args))
      }
  }

  // A call

  private make(lane: Lane, made: Offered, slow: LaneImport, args: Args): number {
    const call = newCall(lane, made, args)
    this.enter(call)
    if (made.isLong(args)) return this.later.note(this.makeWaiting(call, slow))
    const result = made.plain(...args)
    if (call.hasToWait) return this.later.note(this.makeWaiting(call, slow))
    if (result === Answer.NOT_HERE) return slow(...args)
    if (!call.isCalled) return result
    const rest = this.runCalled(lane)
    return typeof rest === "number" ? result : this.later.note(rest.then(() => result))
  }
  /** From the start, because nothing is done yet but the first half of an `open`. */
  private async makeWaiting(plain: Call, slow: LaneImport): Promise<number> {
    const { lane, made, args, half } = plain
    const call = { ...newCall(lane, made, args), mayWait: true, half }
    made.waiting ??= Jspi.promising(made.plain) as WaitingImport
    this.enter(call)
    const result = await made.waiting(...args)
    if (result === Answer.NOT_HERE) {
      const now = slow(...args)
      return this.later.take() ?? now
    }
    if (call.isCalled) await this.runCalled(lane)
    return result
  }
  private runCalled({ seat, called }: Lane): number | Promise<number> {
    return this.waits.whole(seat, called, 0, 0, 0, 0, 0)
  }
  /** The module goes on with this call and nothing else until it waits or is over. */
  private enter(call: Call): void {
    const { lane, made, args } = call
    this.now = call
    this.current.value = this.core.caller(lane.seat.proc.slot)
    copy(lane.window, this.room, made.names, args)
  }
  private over(result: number): void {
    const { lane, made, args, hasToWait } = this.now
    if (!hasToWait && result !== Answer.NOT_HERE) copy(this.room, lane.window, made.tells, args)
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

  /** The module has looked that these addresses are in the window. */
  private stage(): Imports[string] {
    const { stage } = this.core
    const windowOf = (from: number, bytes: number): Uint8Array =>
      this.now.lane.window.subarray(from >>> 0, (from >>> 0) + bytes)
    return {
      fill: as((from: number, offset: number, bytes: number) =>
        stage.set(windowOf(from, bytes), offset),
      ),
      empty: as((offset: number, to: number, bytes: number) =>
        windowOf(to, bytes).set(stage.subarray(offset, offset + bytes)),
      ),
    }
  }
  private host(): Imports[string] {
    const { core, calls } = this
    const { kernel } = calls
    const suspend = as(new Jspi.Suspending(() => this.handed()))
    const wait = (restart: Restart): WebAssembly.ImportValue => {
      const seldom = { restart, interrupted }
      const first = (seen: number, until: number, isForChild: number): number =>
        this.beginWait(seldom, seen, until, isForChild !== 0)
      return returning(WAIT_SIGNATURE, as(first), suspend, this.goOn)
    }
    const slotOf = (): number => this.now.lane.seat.proc.slot
    return {
      wait: wait(Restart.SYS),
      wait_once: wait(Restart.NOHAND),
      wait_on: wait(Restart.NOINTR),
      may_sleep: as(() => (this.now.mayWait ? 1 : 0)),
      called: as(() => {
        this.now.isCalled = true
        return 0
      }),
      over: as((result: number) => this.over(result)),
      leaves_open: as((half: number) => {
        const { now } = this
        if (now.mayWait) return 0
        now.hasToWait = true
        now.half = half
        return 1
      }),
      kept_open: as(() => {
        const { half } = this.now
        this.now.half = 0
        return half
      }),
      now: as(() => performance.now()),
      of_shared: as(ofShared),
      of_wall: as(ofWall),
      wait_for_lock: as(() => core.around.awaitLock()),
      let_go: as(() => kernel.releaseFiles(slotOf())),
      // The signal waits by then, so `called` runs its handler.
      broken_pipe: as(() => {
        const result = calls.brokenPipe(this.now.lane.seat.proc)
        if (result === GONE) throw LEAVE
        return -result
      }),
      progress: as((bytes: number, fd: number) => {
        const { seat } = this.now.lane
        calls.goOnWith(seat.proc, fd)
        // Last, so that an exception before it leaves no half of this.
        seat.progress = bytes
      }),
    }
  }

  // Waiting

  private beginWait(seldom: SeldomWaits, seen: number, until: number, isForChild: boolean): number {
    const { now, calls } = this
    if (!now.mayWait) {
      now.hasToWait = true
      return EINTR
    }
    const { proc } = now.lane.seat
    calls.kernel.parkedAt = seen
    proc.deadline = until
    proc.forChild = isForChild
    this.handed = () => this.wait(now, seldom)
    return SLOW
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
