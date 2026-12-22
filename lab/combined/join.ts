/** How a Worker that has the tables begins: it proves that it lives, and learns whether it may touch them. */
import type { Layout } from "../files/src/shared/layout.ts"
import { holdLock, isTaken } from "../files/src/shared/web-locks.ts"
import type { KnownMemory } from "../threads/shared-images.ts"
import { Files } from "./files.ts"
import type { HostOptions, Wait } from "./host.ts"
import { type BellOf, Kernel } from "./kernel/kernel.ts"
import { bufferOf } from "./kernel/memory.ts"
import type { Compiled } from "./program.ts"
import type { ImageData } from "./system-image.ts"

export interface WorkerSetup {
  readonly memory: WebAssembly.Memory
  readonly at: Layout
  readonly image: ImageData
  readonly number: number
  readonly lockName: string
  /** Which start of this number it is. The page takes it back when it ends the Worker. */
  readonly birth: number
  /** A Web Lock that the page has. */
  readonly pageLock: string
  readonly options: Partial<HostOptions>
  readonly known: readonly Compiled[]
  readonly memories: readonly KnownMemory[]
  readonly wait: Wait
  readonly bell: BellOf | undefined
}
export interface Joined {
  readonly kernel: Kernel
  readonly files: Files
}
export enum Refusal {
  /** It has other Web Locks than the page, so the page could not see that it lives. */
  OtherLocks = "other locks",
  /** It was ended while it started, and its number may belong to another one. */
  Ended = "ended",
}
export async function join({ memory, at, number, lockName, birth, pageLock, bell }: WorkerSetup): Promise<Joined | Refusal> {
  // Held for as long as this Worker lives, so that whoever ends it can tell when it is gone.
  const [seesPage] = await Promise.all([isTaken(navigator.locks, pageLock), holdLock(navigator.locks, lockName)])
  if (!seesPage) return Refusal.OtherLocks
  const kernel = new Kernel(memory, at, number, bell)
  if (!kernel.isAllowed(birth)) return Refusal.Ended
  return { kernel, files: new Files(bufferOf(memory), at, number + 1) }
}
