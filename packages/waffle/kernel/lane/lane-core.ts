/** A trial: three calls of a program behind a lane in the core in Rust. All others stay in TypeScript. */
import { ofShared, ofWall } from "../../store/clock.ts"
import { GONE } from "../abi/calls.ts"
import { ENDLESS, Restart, type Seat, type SeldomWaits } from "../abi/placement.ts"
import { EINTR } from "../abi/wire.ts"
import type { CombinedCalls, RustCore, Task } from "../core.ts"
import type { Imports } from "../core/core.ts"
import type { Waits } from "../core/waits.ts"

const TRIED: Readonly<Record<string, readonly string[]>> = {
  wasi_snapshot_preview1: ["fd_read", "fd_write", "fd_pread"],
  runtime_fs: ["path_filestat_ext"],
}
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
  const wait = (restart: Restart): WebAssembly.ImportValue => {
    const signal = newSignal(restart)
    return as((seen: number, until: number, isForChild: number): never => {
      calls.kernel.parkedAt = seen
      seat.proc.deadline = until
      seat.proc.forChild = isForChild !== 0
      throw signal
    })
  }
  return {
    wait: wait(Restart.SYS),
    wait_once: wait(Restart.NOHAND),
    wait_on: wait(Restart.NOINTR),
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
/** Puts the tried calls into `imports`. */
export function besideLane(
  core: RustCore,
  memory: WebAssembly.Memory,
  imports: WebAssembly.Imports,
  seat: Seat<Task>,
  calls: CombinedCalls,
): (slot: number) => void {
  const own = imports as Imports
  const tried: Imports = {}
  for (const [module, names] of Object.entries(TRIED))
    tried[module] = Object.fromEntries(
      names.flatMap((name) =>
        own[module]?.[name] ? [[name, as(counting(own[module][name]))]] : [],
      ),
    )
  const budget = new WebAssembly.Global({ value: "i32", mutable: true }, ENDLESS)
  const beside = core.beside(memory, tried, budget, waitsOfLane(seat, calls, core))
  for (const [module, calls] of Object.entries(tried)) Object.assign(own[module] ?? {}, calls)
  return (slot) => beside.enter(slot)
}
