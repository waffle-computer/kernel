/** `runtime_gpu`: see docs/host-abi.md. What the calls do is loaded when a program first makes one. */
import { BLOCK } from "../abi/calls.ts"
import { type BlockingImport, NO_DEADLINE, Restart, type Seat } from "../abi/placement.ts"
import { EBADF, EIO, ENODEV, type Guest } from "../abi/wire.ts"
import type { AddedImport, CombinedCalls, Kernel, Task } from "../core.ts"
import type * as Calls from "./calls.ts"
import { page } from "./questions.ts"

type GpuCalls = typeof Calls
type Load = () => Promise<GpuCalls>
/** Only a Worker that runs programs and hears the page has it. A lane's Worker sleeps, and the page runs no programs. */
let loader: Load | undefined
export const loadGraphicsWith = (load: Load): void => void (loader = load)
let loaded: GpuCalls | undefined
/** Processes that wait for it, and why it could not be loaded for them. */
const waiting = new Map<number, Kernel>()
const failed = new Set<number>()

async function load(from: Load): Promise<void> {
  try {
    loaded = await from()
  } catch {
    for (const slot of waiting.keys()) failed.add(slot)
  }
  const woken = Array.from(waiting)
  waiting.clear()
  for (const [slot, kernel] of woken) kernel.wakeProcess(slot)
}
/** That it waits, or why there is no hope. The next call tries again. */
function awaited({ kernel }: CombinedCalls, { slot }: Task, from: Load): number {
  if (failed.delete(slot)) return -EIO
  const asleep = kernel.blockUntil(slot)
  if (waiting.size === 0) void load(from)
  waiting.set(slot, kernel)
  return asleep
}

export function gpuImports(
  seat: Seat<Task>,
  guest: Guest,
  calls: CombinedCalls,
): Readonly<Record<string, AddedImport>> {
  const caller: Calls.Caller = { seat, guest, calls, page, BLOCK, NO_DEADLINE }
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
  /** The same, but no handler runs in the middle of it: that one could not write any commands. */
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
    "runtime_gpu.payload": {
      seldom: (id: number, handle: number, ptr: number, length: number) =>
        made(-EBADF, (gpu) => gpu.payload(caller, id >>> 0, handle >>> 0, ptr >>> 0, length >>> 0)),
    },
    "runtime_gpu.close": {
      seldom: (id: number) => made(-EBADF, (gpu) => gpu.close(caller, id >>> 0)),
    },
  }
}
