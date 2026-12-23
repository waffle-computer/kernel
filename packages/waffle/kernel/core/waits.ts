/** What a call that is made in Rust needs JavaScript for: putting the program's stack aside until its wake word moves, and running its signal handlers. */
import { BLOCK, GONE } from "../abi/calls.ts"
import { type Placement, Restart, type Seat } from "../abi/placement.ts"
import { EINTR } from "../abi/wire.ts"
import type { CombinedCalls } from "../../../../lab/combined/calls.ts"
import type { Task } from "../../../../lab/combined/task.ts"

/** Imports of the module beside a program, see `host` in `crates/kernel/bridge/src/host.rs`. */
export type Waits = Readonly<
  Record<
    | "wait"
    | "wait_for_rest"
    | "wait_for_child"
    | "wait_for_lock"
    | "let_go"
    | "broken_pipe"
    | "progress",
    WebAssembly.ImportValue
  >
>

const HAS_WAITED = 1
export function waitsOf(seat: Seat<Task>, calls: CombinedCalls, placement: Placement<Task>): Waits {
  const wait = (forChild: boolean, restart: Restart): WebAssembly.ImportValue =>
    placement.blocking(seat, {
      arity: 1,
      restart,
      interrupted: () => EINTR,
      // Asked first, it has to wait. Asked again, the wait is over, and the program makes its call once more.
      call: (seen) => {
        const isOver = seat.progress === HAS_WAITED
        seat.progress = isOver ? 0 : HAS_WAITED
        if (isOver) return 0
        calls.kernel.parkedAt = seen
        seat.proc.forChild = forChild
        return BLOCK
      },
    })
  const brokenPipe = (): number => {
    const result = calls.brokenPipe(seat.proc)
    return result === GONE ? GONE : -result
  }
  return {
    wait: wait(false, Restart.SYS),
    // Once a part is done, the call ends with that part when a handler has run, whatever SA_RESTART says.
    wait_for_rest: wait(false, Restart.NOHAND),
    wait_for_child: wait(true, Restart.SYS),
    wait_for_lock: (() => calls.kernel.update(() => {})) as WebAssembly.ImportValue,
    let_go: (() => calls.kernel.releaseFiles(seat.proc.slot)) as WebAssembly.ImportValue,
    broken_pipe: placement.blocking(seat, {
      arity: 0,
      restart: Restart.NOINTR,
      interrupted: () => EINTR,
      call: brokenPipe,
    }),
    progress: ((bytes: number, fd: number) => {
      calls.goOnWith(seat.proc, fd)
      // Last, so that an exception before it leaves no half of this.
      seat.progress = bytes
    }) as WebAssembly.ImportValue,
  }
}
