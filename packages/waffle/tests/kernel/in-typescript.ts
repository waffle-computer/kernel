/** What a test does only because of the core in TypeScript, also when that stands behind the one in Rust. It goes with that core. */
import type { Order } from "../../kernel/core/making.ts"
import { InTypeScript } from "./core/made-in-typescript.ts"
import { OpenFlag, ROOT_INO, Volumes } from "./core.ts"
import type { World } from "./world.ts"

type Files = Pick<World, "files">

/** Makes one thing of a list, with one call after another. */
export function makerInTypeScript({ files }: Files): (order: Order) => number {
  let made: InTypeScript | undefined
  return (order) => {
    // Each call of the store acts for whoever the last one has acted for.
    files.actFor(0, 0)
    made ??= new InTypeScript(files, new Volumes(files))
    return made.make(order)
  }
}
/** Takes the lock from a lost Worker, takes back what it left, and gives the lock back. */
export function takeOverInTypeScript({ files }: Files, gone: number): void {
  if (!files.lock.takeOver(gone + 1)) return
  files.mend()
  files.lock.drop()
}
/** TypeScript opens a file for a call that names it, and a Worker may have ended before it could close that. The page does the same. */
export function closeOrphans({ files }: Files, gone: number): void {
  for (const handle of files.orphansOf(gone)) files.close(handle)
}
/** Those that a start of this Worker has open. They break no rule. */
export const orphansOf = ({ files }: Files, worker: number): readonly number[] =>
  files.orphansOf(worker)
/** A handle on a file that no descriptor has. */
export function openAlone({ files }: Files, path: string): number {
  const handle = files.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (handle < 0) throw new Error(`${path} can't be opened: ${handle}`)
  return handle
}
/** Lets go of such a handle in a change of its own. Only then it shows what an earlier change in TypeScript has noted. */
export function closeAlone(
  { kernel, files }: Pick<World, "kernel" | "files">,
  handle: number,
): void {
  kernel.update(() => files.release(handle))
}
/** What the host puts down after a call that was cut off. */
export function putDown({ kernel, files }: Pick<World, "kernel" | "files">): void {
  kernel.abandon()
  files.closeKept()
}
