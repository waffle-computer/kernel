/** Construction and operations that belong only to the TypeScript comparison. */
import { orphansOf } from "./audit/handles.ts"
import type { Order } from "../../kernel/core/making.ts"
import { InTypeScript } from "./core/made-in-typescript.ts"
import { CombinedCalls, Files, HandleField, Kernel, Locks, Volumes } from "./core.ts"
import { LockKind, LockMode, NO_END } from "../../kernel/tables/file-locks.ts"
import { OpenFlag, ROOT_INO } from "../../kernel/tables/files.ts"
import type { World } from "./world.ts"
import { comparisonKernel } from "./processes.ts"
import type { WorkerCalls } from "../../kernel/worker/task/binding.ts"
import type { WorkerSeat, Stops } from "./selected-world.ts"

type Store = Pick<World, "files">
export function comparisonFiles(files: WorkerCalls["files"]): Files {
  if (files instanceof Files) return files
  throw new Error("no TypeScript file store in this Worker")
}

/** Makes one thing of a list, with one call after another. */
export function makerInTypeScript({ files: given }: Store): (order: Order) => number {
  const files = comparisonFiles(given)
  let made: InTypeScript | undefined
  return (order) => {
    // Each call of the store acts for whoever the last one has acted for.
    files.actFor(0, 0)
    made ??= new InTypeScript(files, new Volumes(files))
    return made.make(order)
  }
}
/** Takes the lock from a lost Worker, takes back what it left, and gives the lock back. */
export function takeOverInTypeScript({ files: given }: Store, gone: number): void {
  const files = comparisonFiles(given)
  if (!files.lock.takeOver(gone + 1)) return
  files.mend()
  files.lock.drop()
}
/** TypeScript opens a file for a call that names it, and a Worker may have ended before it could close that. The page does the same. */
export function closeOrphans({ files }: Store, gone: number): void {
  for (const handle of orphansOf(files, gone)) {
    const result = comparisonFiles(files).close(handle)
    const row = files.at.handle + handle * HandleField.WORDS
    if (result !== 0 || files.w[row + HandleField.INODE] !== 0)
      throw new Error(`could not close handle ${handle} of Worker ${gone}: ${result}`)
  }
}
/** A handle on a file that no descriptor has. */
export function openAlone({ files: given }: Store, path: string): number {
  const files = comparisonFiles(given)
  const handle = files.open(ROOT_INO, path, OpenFlag.READ, 0)
  if (handle < 0) throw new Error(`${path} can't be opened: ${handle}`)
  return handle
}
/** Lets go of such a handle in a change of its own. Only then it shows what an earlier change in TypeScript has noted. */
export function closeAlone(
  { kernel, files }: Pick<World, "kernel" | "files">,
  handle: number,
): void {
  comparisonKernel(kernel).update(() => comparisonFiles(files).release(handle))
}
/** What the host puts down after a call that was cut off. */
export function putDown({ kernel, files }: Pick<World, "kernel" | "files">): void {
  comparisonKernel(kernel).abandon()
  comparisonFiles(files).closeKept()
}

/** TypeScript rejects lock calls on a FIFO. Its recovery still has to release both locks left by a lost Worker. */
export function lockFifoInTypeScript(
  { kernel, files, seat }: World,
  locks: Locks,
  fd: number,
): void {
  const { slot } = seat.proc
  const file = kernel.file(slot, fd)
  const inode = locks.placeOf(
    file,
    comparisonFiles(files).inoOf(comparisonKernel(kernel).handleOf(file)),
  )
  for (const kind of [LockKind.FLOCK, LockKind.PROCESS]) {
    const all = { kind, inode, mode: LockMode.WRITE, start: 0, end: NO_END }
    if (locks.change(slot, file, all, false) !== 0) throw new Error("no lock on the FIFO")
  }
}

/** Its store runs `step` around every change of a word, and `meanwhile` once before it takes the lock. */
class SteppedFiles extends Files {
  step: () => void = () => {}
  constructor({ memory, at, worker, step, stops }: WorkerSeat) {
    super(memory, at, worker + 1)
    this.stops = stops
    if (step) this.step = step
  }
  private readonly stops: Stops
  override begin(): void {
    this.stops.beforeLock()
    super.begin()
  }
  protected override set(address: number, value: number): void {
    this.step()
    super.set(address, value)
    this.step()
  }
  protected override mark(count: number): void {
    this.step()
    super.mark(count)
    this.step()
  }
  /** It moves the position in one go, without the list of what to undo. */
  override readNext(handle: number, into: Uint8Array, shared: boolean): number {
    this.step()
    const count = super.readNext(handle, into, shared)
    this.step()
    return count
  }
  protected override letReadersInto(version: number): void {
    this.step()
    super.letReadersInto(version)
    this.step()
  }
}

export function workerInTypeScript(setup: WorkerSeat): CombinedCalls {
  const { memory, at, worker, bell, step, image, lifecycle } = setup
  const kernel = new Kernel(memory, at, worker, bell)
  kernel.locks = new Locks(kernel)
  if (step) kernel.chaos = step
  return new CombinedCalls(kernel, new SteppedFiles(setup), image, lifecycle, step)
}
