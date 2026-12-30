import type { BlockingImport, Placement, Seat, SystemCall } from "../../abi/placement.ts"
import type { CombinedCalls } from "../../core.ts"
import type { Task } from "./task.ts"

/**
 * How a program with threads waits. Its calls hold the open files that they have looked up with `calls.fileOf`, and here
 * they let go of them: when the import has its answer, and before a handler runs. So nobody else has to think of it. A
 * thread that is ended in the middle of a call leaves that to the tables, see `Kernel.releaseLocked`.
 */
export function holding(
  placement: Placement<Task>,
  seat: Seat<Task>,
  calls: CombinedCalls,
): Placement<Task> {
  seat.notes.push({
    putAside: () => calls.putDown(seat.proc, seat.progress > 0),
    forget: () => void calls.letGo(seat.proc, 0),
    leave: () => calls.letGoOfKept(seat.proc.slot),
  })
  const over =
    (call: SystemCall): SystemCall =>
    (a, b, c, d, e) =>
      calls.letGo(seat.proc, call(a, b, c, d, e))
  return {
    ...placement,
    blocking(seat, spec) {
      // The kernel calls the program with this one inside, also before there is a process. It uses no files.
      if (spec.fromHost) return placement.blocking(seat, spec)
      // All else stays with `spec`. What it answers for `restart` can depend on the process, and there may be none yet, so nothing is read here.
      const held: BlockingImport = Object.create(spec, {
        call: { value: over(spec.call) },
        interrupted: { value: over(spec.interrupted) },
      })
      return placement.blocking(seat, held)
    },
    plain(seat, call, signature, waits) {
      const work = call as (...args: unknown[]) => unknown
      const held = ((...args: unknown[]) =>
        calls.letGo(seat.proc, work(...args))) as WebAssembly.ImportValue
      return placement.plain(seat, held, signature, waits)
    },
  }
}
