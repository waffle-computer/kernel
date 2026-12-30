/** Adds the folder to the core in TypeScript. */
import type { CombinedCalls, Kernel } from "../../../core.ts"
import { Kind } from "../../../tables/kinds.ts"
import { standInFront } from "../../../calls/seldom.ts"
import { HeldFiles } from "../files.ts"
import type { OpenFiles } from "../open-files.ts"
import { Paths } from "../paths.ts"
import { CoreInTypeScript } from "./core.ts"
import { addFileCalls, kindFor, seldomOnFiles } from "./file-calls.ts"
import { addPathCalls, seldomWithPaths } from "./path-calls.ts"

export function addTables(kernel: Kernel, open: OpenFiles): void {
  kernel.types[Kind.FOLDER] = kindFor(kernel, open)
  const { mutex } = kernel
  const before = mutex.onDropped
  mutex.onDropped = () => {
    before?.()
    open.closeNow()
  }
}
export function addCalls(calls: CombinedCalls, open: OpenFiles): void {
  const core = new CoreInTypeScript(calls)
  const paths = new Paths(open, core)
  const held = new HeldFiles(open, core)
  addPathCalls(calls, paths)
  addFileCalls(calls, core, held, open)
  standInFront(calls, (own) => ({
    ...own,
    ...seldomWithPaths(calls, paths, own),
    ...seldomOnFiles(calls, core, held, own),
  }))
}
