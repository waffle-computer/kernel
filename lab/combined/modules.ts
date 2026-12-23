/** What modules beside the kernel add to it. The entry file of a page or Worker fills this in before anything starts. */
import type { Seat, BlockingImport } from "../abi/placement.ts"
import type { Guest } from "../abi/wire.ts"
import type { CombinedCalls } from "./calls.ts"
import type { Kernel } from "./kernel/kernel.ts"
import type { Task } from "./task.ts"

/** An import with a path. It answers `BLOCK` when a name or room has to come from the disk first, and has changed nothing then. */
export interface SeldomImport {
  readonly seldom: (...args: never[]) => number
}
/** An import that may wait, or a plain function. */
export type AddedImport = BlockingImport | SeldomImport | ((...args: never[]) => unknown)
/** The name of the import that a program never asks for: the second half of an `open` that may wait. It finds the descriptor plus one in `seat.progress`. */
export const FINISH_OPEN = "finish open"
export interface Modules {
  readonly kernel: ((kernel: Kernel) => void)[]
  readonly calls: ((calls: CombinedCalls) => void)[]
  readonly imports: ((seat: Seat<Task>, guest: Guest, calls: CombinedCalls) => Readonly<Record<string, AddedImport>>)[]
}
export const modules: Modules = { kernel: [], calls: [], imports: [] }
