/** Adds the folder to the kernel. The page and each thread have the same tables, and only threads make calls for programs. */
import type { Scheduler } from "../../core/host/scheduler.ts"
import type { WorkerCalls } from "../../worker/task/binding.ts"
import type { ProgramsElsewhere } from "../../worker/program-file.ts"
import type { Computer } from "./computer.ts"
import { CoreInRust } from "./in-rust/core.ts"
import { addCalls } from "./in-rust/install.ts"
import { OpenFiles, type Shared } from "./open-files.ts"
import { Paths } from "./paths.ts"
import { programsBy } from "./programs.ts"

const known = new WeakMap<Scheduler, OpenFiles>()
/** The folder as the page or this thread has it. */
export const folderOf = (kernel: Scheduler): OpenFiles => known.get(kernel)!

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

/** The folder of a thread that runs programs. `find` answers what the page has shared when a program has come there. */
export function inThread(find: () => Shared, computer?: Computer) {
  return (calls: WorkerCalls): ProgramsElsewhere => {
    const open = install(calls.kernel, find, computer)
    addCalls(calls.core, open)
    return programsBy(new Paths(open, new CoreInRust(calls.core)))
  }
}
const notYet = (): never => {
  throw new Error("no folder of the computer was mounted")
}
/** The page makes no calls of programs, and only closes files. It says itself what is shared, once it has mounted a folder. */
export function pageFolder(kernel: Scheduler, computer?: Computer): OpenFiles {
  return known.get(kernel) ?? install(kernel, notYet, computer)
}
