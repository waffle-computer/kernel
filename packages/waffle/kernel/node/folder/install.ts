/** Adds the folder to the kernel. The page and each thread have the same tables, and only threads make calls for programs. */
import type { CombinedCalls, Kernel, RustCore } from "../../core.ts"
import type { Scheduler } from "../../core/host/scheduler.ts"
import type { WorkerCalls } from "../../worker/task/binding.ts"
import type { Feature } from "../../feature.ts"
import type { ProgramsElsewhere } from "../../worker/program-file.ts"
import type { Computer } from "./computer.ts"
import { CoreInRust } from "./in-rust/core.ts"
import { addCalls as addCallsInRust } from "./in-rust/install.ts"
import { CoreInTypeScript } from "./in-typescript/core.ts"
import { addCalls, addTables } from "./in-typescript/install.ts"
import { OpenFiles, type Shared } from "./open-files.ts"
import { Paths } from "./paths.ts"
import { programsBy } from "./programs.ts"

const known = new WeakMap<Scheduler, OpenFiles>()
/** The folder as the page or this thread has it. */
export const folderOf = (kernel: Scheduler): OpenFiles => known.get(kernel)!
/** The one of this thread, if the kernel's core is in Rust. */
const coreInRust = (kernel: Kernel): RustCore | undefined => kernel.core as RustCore | undefined

function install(kernel: Scheduler, find: () => Shared, computer?: Computer): OpenFiles {
  const open = new OpenFiles(find, computer)
  known.set(kernel, open)
  kernel.onClosedInFolder = (ticket) => open.close(ticket)
  const { mutex } = kernel
  const before = mutex.onDropped
  mutex.onDropped = () => {
    before?.()
    open.closeNow()
  }
  return open
}
const tablesWith =
  (find: () => Shared, computer?: Computer): NonNullable<Feature["tables"]> =>
  (kernel) =>
    addTables(kernel, install(kernel, find, computer))

/** The Rust Worker has no comparison features to register. */
export function inThread(find: () => Shared, computer?: Computer) {
  return (calls: WorkerCalls): ProgramsElsewhere => {
    if ("fast" in calls) return programsIn(calls)
    const open = install(calls.kernel, find, computer)
    addCallsInRust(calls.core, open)
    return programsBy(new Paths(open, new CoreInRust(calls.core)))
  }
}
const notYet = (): never => {
  throw new Error("no folder of the computer was mounted")
}
/** A Rust page owns only the host callback. A comparison page has already attached its folder. */
export function pageFolder(kernel: Scheduler, computer?: Computer): OpenFiles {
  return known.get(kernel) ?? install(kernel, notYet, computer)
}

/** The page says itself what is shared, once it has mounted a folder. */
export const folderOnPage: Feature = { tables: tablesWith(notYet) }
/** `find` answers that when a program has come to the folder. */
export const folderInThread = (find: () => Shared, computer?: Computer): Feature => ({
  tables: tablesWith(find, computer),
  calls(calls) {
    const core = coreInRust(calls.kernel)
    const open = folderOf(calls.kernel)
    // What the core in Rust still leaves to the one in TypeScript is never about the folder.
    if (core) addCallsInRust(core, open)
    else addCalls(calls, open)
  },
})
/** Programs in the folder, for whoever starts them. */
export function programsIn(calls: CombinedCalls): ProgramsElsewhere {
  const core = coreInRust(calls.kernel)
  const asked = core ? new CoreInRust(core) : new CoreInTypeScript(calls)
  return programsBy(new Paths(folderOf(calls.kernel), asked))
}
