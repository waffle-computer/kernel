/** Adds the folder to the kernel. The page and each thread have the same tables, and only threads make calls for programs. */
import type { Feature } from "../../feature.ts"
import { type Kernel, Kind } from "../../core.ts"
import { addChanges } from "./changes.ts"
import type { Computer } from "./computer.ts"
import { addFiles, kindFor } from "./files.ts"
import { LastNames } from "./last-names.ts"
import { addNames } from "./names.ts"
import { OpenFiles, type Shared } from "./open-files.ts"
import { addOpening } from "./opening.ts"
import { Paths } from "./paths.ts"
import { addWriting } from "./written.ts"

const known = new WeakMap<Kernel, OpenFiles>()
/** The folder as the page or this thread has it. */
export const folderOf = (kernel: Kernel): OpenFiles => known.get(kernel)!

const tablesWith =
  (find: () => Shared, computer?: Computer): NonNullable<Feature["tables"]> =>
  (kernel) => {
    const open = new OpenFiles(find, computer)
    known.set(kernel, open)
    // The core in Rust says it after the lock, and the one in TypeScript under it.
    kernel.onClosedInFolder = (ticket) => open.close(ticket)
    kernel.types[Kind.FOLDER] = kindFor(kernel, open)
    const { mutex } = kernel
    const before = mutex.onDropped
    mutex.onDropped = () => {
      before?.()
      open.closeNow()
    }
  }
const notYet = (): never => {
  throw new Error("no folder of the computer was mounted")
}
/** The page says itself what is shared, once it has mounted a folder. */
export const folderOnPage: Feature = { tables: tablesWith(notYet) }
/** `find` answers that when a program has come to the folder. */
export const folderInThread = (find: () => Shared, computer?: Computer): Feature => ({
  tables: tablesWith(find, computer),
  calls(calls) {
    const open = folderOf(calls.kernel)
    const paths = new Paths(calls, open)
    const names = new LastNames(calls, paths)
    addNames(calls, paths, open)
    addOpening(calls, paths, open)
    addFiles(calls, paths, open)
    addWriting(calls, paths, open)
    addChanges(calls, paths, names, open)
  },
})
