/** Adds the folder to the kernel. The page and each thread have the same tables, and only threads make calls for programs. */
import type { CombinedCalls, Kernel, RustCore } from "../../core.ts"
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

const known = new WeakMap<Kernel, OpenFiles>()
/** The folder as the page or this thread has it. */
export const folderOf = (kernel: Kernel): OpenFiles => known.get(kernel)!
/** The one of this thread, if the kernel's core is in Rust. */
const coreInRust = (kernel: Kernel): RustCore | undefined => kernel.core as RustCore | undefined

const tablesWith =
  (find: () => Shared, computer?: Computer): NonNullable<Feature["tables"]> =>
  (kernel) => {
    const open = new OpenFiles(find, computer)
    known.set(kernel, open)
    // The core in Rust says it after the lock, and the one in TypeScript under it.
    kernel.onClosedInFolder = (ticket) => open.close(ticket)
    addTables(kernel, open)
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
