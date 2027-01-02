import { type RustCore } from "../../core.ts"
import { NO_THREAD, type Unfinished } from "../../worker/task/unfinished.ts"
import { workerBuffers } from "../delivery/worker.ts"
import type { LocalBuffers, Patience, Publish } from "./contract.ts"
import { FileParts } from "./parts.ts"

const known = new WeakMap<RustCore, FileParts>()

/** For all programs of a Worker, and for what it reads by itself. */
export function workerFiles(
  core: RustCore,
  publish: Publish,
  buffers: LocalBuffers = workerBuffers(core),
): FileParts {
  const made = known.get(core)
  if (made) return made
  const parts = new FileParts(core, buffers, publish, new WorkerPatience(core))
  known.set(core, parts)
  core.mapped = parts
  return parts
}

class WorkerPatience implements Patience {
  constructor(private readonly core: RustCore) {}

  ask(by: Unfinished, asked: number): number {
    by.asked = asked
    this.core.askDisk(by)
    return 0
  }
  brought(by: Unfinished): number {
    return this.core.brought(by)
  }
  over(by: Unfinished): void {
    this.core.diskOver(by)
  }
  // Nobody wakes a Worker that reads for itself. It looks now and then.
  seen({ waiter }: Unfinished): number {
    return waiter === NO_THREAD ? 0 : this.core.wakeWord(waiter)
  }
  rest(by: Unfinished, seen: number, ms: number): void {
    if (by.waiter === NO_THREAD) return
    this.core.around.parkedAt = seen
    setTimeout(() => this.wake(by), ms)
  }
  wake({ waiter }: Unfinished): void {
    if (waiter !== NO_THREAD) this.core.wakeProcess(waiter)
  }
  /** One that reads ahead gives up instead of waiting for the lock. */
  awaitLock({ waiter }: Unfinished): void {
    if (waiter !== NO_THREAD) this.core.around.awaitLock()
  }
}
