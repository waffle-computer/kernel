/** `runtime_gpu`: see docs/host-abi.md. What the calls do is loaded when a program first makes one. */
import { BLOCK } from "../abi/calls.ts"
import {
  type BlockingImport,
  NO_DEADLINE,
  type Note,
  Restart,
  type Seat,
} from "../abi/placement.ts"
import { EBADF, EIO, ENODEV, type Guest } from "../abi/wire.ts"
import type { AddedImport } from "../abi/imports.ts"
import type { WorkerCalls, WorkerKernel as Kernel } from "../worker/task/binding.ts"
import type { Task } from "../worker/task/task.ts"
import type * as Calls from "./calls.ts"
import { page } from "./questions.ts"

type GpuCalls = typeof Calls
type Load = () => Promise<GpuCalls>
/** Only a Worker that runs programs and hears the page has it. A lane's Worker sleeps, and the page runs no programs. */
let loader: Load | undefined
export const loadGraphicsWith = (load: Load): void => void (loader = load)
let loaded: GpuCalls | undefined
/** Those that wait for it, and those for whom it could not be loaded. The next process may have the same row. */
const waiting = new Map<Task, Kernel>()
const failed = new WeakSet<Task>()

async function load(from: Load): Promise<void> {
  try {
    loaded = await from()
  } catch {
    for (const task of waiting.keys()) failed.add(task)
  }
  const woken = Array.from(waiting)
  waiting.clear()
  for (const [{ slot }, kernel] of woken) kernel.wakeProcess(slot)
}
/** That it waits, or why there is no hope. The next call tries again. */
function awaited({ kernel }: WorkerCalls, task: Task, from: Load): number {
  if (failed.delete(task)) return -EIO
  const asleep = kernel.blockUntil(task.slot)
  if (waiting.size === 0) void load(from)
  waiting.set(task, kernel)
  return asleep
}

/**
 * What a call has noted ends with that call. A handler may leave it for good, with `siglongjmp`, `exec` or `pthread_exit`, so a
 * call that reads lets others read while handlers run.
 */
export function noteOf(seat: Calls.Caller["seat"], noted: Calls.AllNoted): Note {
  const forget = (): void => {
    noted.get(seat.proc)?.reading?.turn?.endRead()
    noted.delete(seat.proc)
  }
  return {
    putAside() {
      const { proc } = seat
      const isReading = noted.get(proc)?.reading !== undefined
      forget()
      return () => {
        if (isReading) noted.set(proc, { reading: {} })
      }
    },
    forget,
  }
}

export function gpuImports(
  seat: Seat<Task>,
  guest: Guest,
  calls: WorkerCalls,
): Readonly<Record<string, AddedImport>> {
  const noted: Calls.AllNoted = new WeakMap()
  seat.notes.push(noteOf(seat, noted))
  const caller: Calls.Caller = { seat, guest, calls, page, noted, BLOCK, NO_DEADLINE }
  const made = (none: number, work: (gpu: GpuCalls) => number): number => {
    if (!loader) return none
    return loaded ? work(loaded) : awaited(calls, seat.proc, loader)
  }
  /** No signal ends one. A handler that is due runs while it waits. */
  const waits = (signature: string, call: BlockingImport["call"]): BlockingImport => ({
    call,
    interrupted: call,
    restart: Restart.NOINTR,
    arity: signature.length,
    signature,
  })
  /** The same, but no handler runs in the middle of it. One that left the call with `siglongjmp` would leave half of its commands. */
  const whole = (signature: string, call: BlockingImport["call"]): BlockingImport => ({
    ...waits(signature, call),
    isQuiet: () => true,
  })
  return {
    "runtime_gpu.open": whole("ii", (flags, out) =>
      made(-ENODEV, (gpu) => gpu.open(caller, flags, out >>> 0)),
    ),
    "runtime_gpu.append": whole("iii", (id, ptr, length) =>
      made(-EBADF, (gpu) => gpu.append(caller, id >>> 0, ptr >>> 0, length >>> 0)),
    ),
    "runtime_gpu.completions": waits("iiifi", (id, ptr, length, ns, out) =>
      made(-EBADF, (gpu) =>
        gpu.completions(caller, id >>> 0, ptr >>> 0, length >>> 0, ns, out >>> 0),
      ),
    ),
    "runtime_gpu.payload": whole("iiii", (id, handle, ptr, length) =>
      made(-EBADF, (gpu) => gpu.payload(caller, id >>> 0, handle >>> 0, ptr >>> 0, length >>> 0)),
    ),
    "runtime_gpu.close": whole("i", (id) => made(-EBADF, (gpu) => gpu.close(caller, id >>> 0))),
  }
}
