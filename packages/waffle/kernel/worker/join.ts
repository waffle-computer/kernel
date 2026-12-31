/** How a Worker that has the tables begins: it proves that it lives, and learns whether it may touch them. */
import type { KernelLayout } from "../tables/memory.ts"
import { coreFrom, workerInRust } from "../core.ts"
import { type Binding, type WorkerCalls, comparisonAt } from "./task/binding.ts"
import type { BellOf } from "../tables/process.ts"
import { holdLock, isTaken } from "../../store/disk/web-locks.ts"
import type { KnownMemory } from "./shared-images.ts"
import type { SentOptions } from "./options.ts"
import type { Compiled, CompiledFile } from "./program.ts"
import type { ImageData } from "../late/system-image.ts"
import { page } from "../graphics/questions.ts"
import { TABLES_VERSION } from "../tables-version.ts"
import { takePageClock } from "./page-clock.ts"

export interface WorkerSetup {
  /** The page's `TABLES_VERSION`. */
  readonly version: number
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
  readonly image: ImageData
  readonly number: number
  readonly lockName: string
  /** Which start of this number it is. The page takes it back when it ends the Worker. */
  readonly birth: number
  /** A Web Lock that the page has. */
  readonly pageLock: string
  /** Where the Worker comes from that checks large programs. */
  readonly admission: string | undefined
  /** Where it finds a file of the runtime that only it needs, see `Sources.folder`. */
  readonly folder: string | undefined
  readonly options: SentOptions
  readonly known: readonly Compiled[]
  readonly knownFiles: readonly CompiledFile[]
  readonly memories: readonly KnownMemory[]
  readonly bell: BellOf | undefined
}
export type Bind<C extends WorkerCalls = WorkerCalls> = (
  setup: WorkerSetup,
) => Binding<C> | undefined

export function bind(setup: WorkerSetup): Binding | undefined {
  const make = coreFrom(setup.options.core)
  if (!make) return comparisonAt(setup)
  if (!workerInRust) throw new Error("missing Rust Worker binding")
  return workerInRust(setup, make)
}

export enum Refusal {
  /** Its script has other tables than the page, and would write into the wrong words. */
  OtherBuild = "other build",
  /** It has other Web Locks than the page, so the page could not see that it lives. */
  OtherLocks = "other locks",
  /** It was ended while it started, and its number may belong to another one. */
  Ended = "ended",
}
export async function join<C extends WorkerCalls>(
  setup: WorkerSetup,
  build: Bind<C>,
): Promise<Binding<C> | Refusal> {
  const { version, lockName, pageLock } = setup
  if (version !== TABLES_VERSION) return Refusal.OtherBuild
  // Held for as long as this Worker lives, so that whoever ends it can tell when it is gone.
  const locks = Promise.all([
    isTaken(navigator.locks, pageLock),
    holdLock(navigator.locks, lockName),
  ])
  takePageClock((question) => postMessage(question))
  page.postWith((message) => postMessage(message))
  const [seesPage] = await locks
  if (!seesPage) return Refusal.OtherLocks
  return build(setup) ?? Refusal.Ended
}
