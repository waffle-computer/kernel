/** A trial: three calls of a program behind a lane in the core in Rust. All others stay in TypeScript. */
import { ofShared, ofWall } from "../../store/clock.ts"
import { GONE } from "../abi/calls.ts"
import { ENDLESS, Restart, type Seat, type SeldomWaits } from "../abi/placement.ts"
import { EINTR } from "../abi/wire.ts"
import type { CombinedCalls, RustCore, Task } from "../core.ts"
import type { Imports } from "../core/core.ts"
import { Answer } from "../core/shared-numbers.ts"
import { laneRoomOf } from "../core/tables.ts"
import type { Waits } from "../core/waits.ts"
import { WINDOW_BYTES } from "./layout.ts"

const TRIED: Readonly<Record<string, readonly string[]>> = {
  wasi_snapshot_preview1: ["fd_read", "fd_write"],
  runtime_fs: ["path_filestat_ext"],
}
/** Set by the call that was just made, when it has to wait. */
export const asked: { seldom: SeldomWaits | undefined } = { seldom: undefined }
/** Calls that went on in TypeScript, for whoever measures. */
export const left = { calls: 0 }
const counting =
  (call: unknown) =>
  (...args: number[]): number => {
    left.calls++
    return (call as (...args: number[]) => number)(...args)
  }
const interrupted = (): number => EINTR
/** The call has to wait, and is made again as a whole after that. This Worker answers all lanes, so it may not sleep in one. */
export class WouldWait extends Error {
  constructor(readonly seldom: SeldomWaits) {
    super("the call would wait")
  }
}
/** Made once, because an engine writes down the stack for each new one, which takes longer than the call. */
const newSignal = (restart: Restart): WouldWait => new WouldWait({ restart, interrupted })
const as = (call: unknown): WebAssembly.ImportValue => call as WebAssembly.ImportValue

function waitsOfLane(seat: Seat<Task>, calls: CombinedCalls, core: RustCore): Waits {
  const note = (seen: number, until: number, isForChild: number): void => {
    calls.kernel.parkedAt = seen
    seat.proc.deadline = until
    seat.proc.forChild = isForChild !== 0
  }
  /** The call ends as if a signal had come, and `LaneHost` takes no notice of what it answers. An exception would take longer than the call. */
  const wait = (restart: Restart): WebAssembly.ImportValue => {
    const seldom = { restart, interrupted }
    return as((seen: number, until: number, isForChild: number): number => {
      note(seen, until, isForChild)
      asked.seldom = seldom
      return EINTR
    })
  }
  /** One that waits for the disk may not end, or it would let go of what the disk answers. */
  const signal = newSignal(Restart.NOINTR)
  const waitOn = as((seen: number, until: number, isForChild: number): never => {
    note(seen, until, isForChild)
    throw signal
  })
  return {
    wait: wait(Restart.SYS),
    wait_once: wait(Restart.NOHAND),
    wait_on: waitOn,
    may_sleep: as(() => 0),
    // The next look at `L.Attention` runs them.
    called: as(() => 0),
    now: as(() => performance.now()),
    of_shared: as(ofShared),
    of_wall: as(ofWall),
    wait_for_lock: as(() => core.around.awaitLock()),
    broken_pipe: as(() => {
      const result = calls.brokenPipe(seat.proc)
      return result === GONE ? GONE : -(result as number)
    }),
    let_go: as(() => calls.kernel.releaseFiles(seat.proc.slot)),
    pause: as(() => 0),
    progress: as((bytes: number, fd: number) => {
      calls.goOnWith(seat.proc, fd)
      seat.progress = bytes
    }),
  }
}
type Call = (...args: number[]) => number
const PIECE_BYTES = 8
const notHere = as(() => Answer.NOT_HERE)

/** Puts the tried calls into `imports`. They work on a copy of what the call has in the window, in some room behind the tables. */
export function besideLane(
  core: RustCore,
  buffer: SharedArrayBuffer,
  imports: WebAssembly.Imports,
  seat: Seat<Task>,
  calls: CombinedCalls,
): (slot: number) => void {
  const { tables } = core.modules
  const base = laneRoomOf(core.around.at)
  const window = new Uint8Array(buffer)
  const view = new DataView(buffer)
  const room = new Uint8Array(tables.buffer, base, WINDOW_BYTES)
  const roomView = new DataView(tables.buffer, base, WINDOW_BYTES)
  const own = imports as Imports
  const tried: Imports = {}
  for (const [module, names] of Object.entries(TRIED))
    tried[module] = Object.fromEntries(
      names.flatMap((name) => (own[module]?.[name] ? [[name, notHere]] : [])),
    )
  const budget = new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS)
  const beside = core.beside(tables, tried, budget, waitsOfLane(seat, calls, core))
  const holds = (at: number, bytes: number): boolean =>
    at >= 0 && bytes >= 0 && at + bytes <= WINDOW_BYTES
  const copyIn = (at: number, bytes: number): void => room.set(window.subarray(at, at + bytes), at)
  const copyOut = (at: number, bytes: number): void => window.set(room.subarray(at, at + bytes), at)

  const files = tried.runtime_fs!
  const wasi = tried.wasi_snapshot_preview1!
  const wrap = (
    module: string,
    name: string,
    from: Imports[string],
    make: (fast: Call, slow: Call) => Call,
  ): void => {
    const slow = own[module]?.[name] as Call | undefined
    if (slow) own[module]![name] = as(make(from[name] as unknown as Call, counting(slow)))
  }
  wrap("runtime_fs", "path_filestat_ext", files, (fast, slow) => (...args) => {
    const [directory, flags, path, pathBytes, out, outBytes] = args as [
      number,
      number,
      number,
      number,
      number,
      number,
    ]
    if (!holds(path, pathBytes) || !holds(out, outBytes)) return slow(...args)
    copyIn(path, pathBytes)
    copyIn(out, outBytes)
    const result = fast(directory, flags, base + path, pathBytes, base + out, outBytes)
    if (result === Answer.NOT_HERE) return slow(...args)
    copyOut(out, outBytes)
    return result
  })
  const moving =
    (reads: boolean) =>
    (fast: Call, slow: Call): Call =>
    (...args) => {
      const [fd, list, count, out] = args as [number, number, number, number]
      if (count !== 1 || !holds(list, PIECE_BYTES) || !holds(out, 4)) return slow(...args)
      const at = view.getUint32(list, true)
      const bytes = view.getUint32(list + 4, true)
      if (!holds(at, bytes)) return slow(...args)
      if (!reads) copyIn(at, bytes)
      roomView.setUint32(list, base + at, true)
      roomView.setUint32(list + 4, bytes, true)
      const result = fast(fd, base + list, count, base + out)
      if (result === Answer.NOT_HERE) return slow(...args)
      if (result !== 0) return result
      const moved = roomView.getUint32(out, true)
      if (reads) copyOut(at, Math.min(moved, bytes))
      view.setUint32(out, moved, true)
      return result
    }
  wrap("wasi_snapshot_preview1", "fd_read", wasi, moving(true))
  wrap("wasi_snapshot_preview1", "fd_write", wasi, moving(false))
  return (slot) => beside.enter(slot)
}
