/** How a Worker that has the tables begins: it proves that it lives, and learns whether it may touch them. */
import type { KernelLayout } from "../../tables/memory.ts"
import { bindWorker, RustCore } from "../../core.ts"
import type { Binding } from "../task/binding.ts"
import type { BellOf } from "../../tables/process.ts"
import type { KnownMemory } from "../shared-images.ts"
import type { SentOptions } from "../options.ts"
import type { Compiled, CompiledFile } from "../program.ts"
import type { ImageData } from "../../late/system-image.ts"
import { page } from "../../graphics/questions.ts"
import { TABLES_VERSION } from "../../tables-version.ts"
import { takePageClock } from "../page-clock.ts"
import { isSeen, showLife } from "./seen.ts"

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
export type Bind = (setup: WorkerSetup) => Binding | undefined

export const bind: Bind = (setup) =>
  bindWorker(setup, (around) => new RustCore(setup.options.core, around))

export enum Refusal {
  /** Its script has other tables than the page, and would write into the wrong words. */
  OtherBuild = "other build",
  /** It has other Web Locks than the page, so the page could not see that it lives. */
  OtherLocks = "other locks",
  /** It was ended while it started, and its number may belong to another one. */
  Ended = "ended",
}
export async function join(setup: WorkerSetup, build: Bind): Promise<Binding | Refusal> {
  const { version, lockName } = setup
  if (version !== TABLES_VERSION) return Refusal.OtherBuild
  const post = (message: unknown): void => postMessage(message)
  await showLife(lockName, post)
  // The page can look for the lock meanwhile.
  takePageClock(post)
  page.postWith(post)
  if (!(await isSeen(post))) return Refusal.OtherLocks
  return build(setup) ?? Refusal.Ended
}
