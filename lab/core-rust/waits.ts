/** What a call that is made in Rust needs JavaScript for: putting the program's stack aside until its wake word moves, and running its signal handlers. */
import { BLOCK, GONE } from "../abi/calls.ts"
import { type Placement, Restart, type Seat } from "../abi/placement.ts"
import { EINTR } from "../abi/wire.ts"
import type { CombinedCalls } from "../combined/calls.ts"
import type { Task } from "../combined/task.ts"

/** Imports of the module beside a program, see `slow` in `bridge/src/lib.rs`. A type and no interface, because it is spread into a record. */
export type Waits = Readonly<Record<"wait" | "wait_for_child" | "broken_pipe" | "progress", WebAssembly.ImportValue>>

const HAS_WAITED = 1
export function waitsOf(seat: Seat<Task>, calls: CombinedCalls, placement: Placement<Task>): Waits {
  const wait = (forChild: boolean): WebAssembly.ImportValue =>
    placement.blocking(seat, {
      arity: 1,
      restart: Restart.SYS,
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
    wait: wait(false),
    wait_for_child: wait(true),
    broken_pipe: placement.blocking(seat, { arity: 0, restart: Restart.NOINTR, interrupted: () => EINTR, call: brokenPipe }),
    progress: ((bytes: number) => void (seat.progress = bytes)) as WebAssembly.ImportValue,
  }
}
