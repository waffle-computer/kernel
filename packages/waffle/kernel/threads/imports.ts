/** The imports that a program with threads needs beside those of `abi/imports.ts`, as far as the host makes them. */
import { wallNow } from "../../store/clock.ts"
import type { Placement, Seat } from "../abi/placement.ts"
import { Clock, clockErrno, type GuestMemory, writeNs } from "../abi/wire.ts"
import type { WorkerCalls } from "../worker/task/binding.ts"
import type { Task } from "../worker/task/task.ts"

/** The program stops with a trap, as the engine's own instruction would. */
const TRAP = -1
/** The core takes waits for a word of a shared memory. In one that nobody shares they still have to link. */
const trap = (): number => TRAP

type Make = () => WebAssembly.ImportValue

export function threadImports(
  seat: Seat<Task>,
  guest: GuestMemory,
  calls: Pick<WorkerCalls, "core" | "cpuTime" | "spawnThread">,
  placement: Placement<Task>,
): Readonly<Record<string, Make>> {
  const plain =
    (call: (...args: never[]) => unknown, signature: string): Make =>
    () =>
      placement.plain(seat, call as WebAssembly.ImportValue, signature)

  const read = (which: number): number => {
    if (which === Clock.REALTIME) return wallNow()
    if (which === Clock.MONOTONIC) return calls.core.moment()
    return calls.cpuTime(seat.proc, which === Clock.PROCESS_CPU)
  }
  function clock(which: number, _precision: bigint, out: number): number {
    const errno = clockErrno(guest, which, out)
    if (errno !== 0) return errno
    writeNs(guest.view, out >>> 0, read(which))
    return 0
  }
  return {
    "wasi.thread-spawn": plain((argument: number) => calls.spawnThread(seat.proc, argument), "i"),
    "wasi_snapshot_preview1.clock_time_get": plain(clock, "iIi"),
    "runtime_proc.__waffle_wait32": plain(trap, "iifi"),
    "runtime_proc.__waffle_wait64": plain(trap, "iIfi"),
  }
}
