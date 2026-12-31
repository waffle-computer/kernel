/**
 * How the page's runtime stands, for a case that hangs. Most cases make runtimes of their own, in many ways, and each of them tells its
 * disk Worker where its tables are before anything else. So this listens there.
 */
import type { MemorySetup, OwnDiskSetup } from "../../../../kernel/page/disk-messages.ts"
import { DISK_OWNER } from "../../../../kernel/tables/layout.ts"
import { DiskHold, FileState, Head } from "../../../../kernel/tables/store.ts"
import { Scheduler } from "../../../../kernel/core/host/scheduler.ts"

type Setup = OwnDiskSetup | MemorySetup
interface Told extends Pick<Setup, "at" | "name"> {
  /** Some cases look whether a runtime's memory goes away. */
  readonly memory: WeakRef<SharedArrayBuffer>
}
const WORDS = [
  "DISK_GONE",
  "FAILED",
  "DISK_WAKE",
  "SYNC_WANT",
  "SYNC_DONE",
  "COMMITTING",
  "PAGE_STOPPED",
] as const
let last: Told | undefined

const isSetup = (message: unknown): message is Setup =>
  typeof message === "object" && message !== null && "life" in message && "memory" in message

/** Before the first runtime of the page. */
export function watchDisks(): void {
  const { postMessage } = Worker.prototype
  Worker.prototype.postMessage = function (this: Worker, message: unknown, ...more: []) {
    if (isSetup(message)) {
      const { memory, at, name } = message
      last = { memory: new WeakRef(memory), at, name }
    }
    postMessage.call(this, message, ...more)
  }
}
/** What the last one that was started has of its volume, and what every process and Worker does. */
export function describeLastDisk(): readonly string[] {
  if (!last) return ["no disk Worker was started"]
  const { at, name = "in memory" } = last
  const memory = last.memory.deref()
  if (!memory) return [`volume ${name}: its runtime is gone`]
  const w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
  const words = WORDS.map((head) => `${head} ${Atomics.load(w, Head[head])}`)
  const file = FileState[Atomics.load(w, Head.FILE_STATE)]
  const hold = DiskHold[Atomics.load(w, Head.DISK_HOLD)]
  return [`volume ${name}: file ${file}, hold ${hold}, ${words.join(", ")}`].concat(
    new Scheduler(memory, at, DISK_OWNER).describe(),
  )
}
