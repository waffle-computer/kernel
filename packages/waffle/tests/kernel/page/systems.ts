/** Systems as the page starts them, with the core that `LAB_CORE` chooses, and the Workers and programs that a test plays in them. */
import { wordsOf } from "../../../kernel/core/source.ts"
import type { SystemOptions } from "../../../kernel/page/system.ts"
import { AREAS, buildOf, Core } from "../core/builds.ts"
import { coreFile, isInRust } from "../core/files.ts"
import { sourceOf } from "../core/source.ts"
import { memories } from "../core/version.ts"
import type { Kernel } from "../core.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { Beside, workerOn } from "./beside.ts"

const inRust = sourceOf(buildOf(Core.RUST, coreFile))
/** For `System.boot`. Whoever plays a Worker of such a system works on the same tables, also while it starts. */
export const chosenCore: Pick<SystemOptions, "core"> = isInRust()
  ? {
      core: {
        ...inRust,
        async loadModules(moduleOf, at, areas, gates) {
          // Even a page with one real Worker needs room for the programs beside it.
          const workers = Math.max(areas.workers, AREAS.workers)
          const modules = await inRust.loadModules(moduleOf, at, { ...areas, workers }, gates)
          memories.set(wordsOf(modules), modules)
          return modules
        },
      },
    }
  : {}
/** The tables of a system. */
interface Tables {
  readonly memory: SharedArrayBuffer
  readonly at: KernelLayout
}
/** The tables as Worker `number` has them. */
export const workerOf = ({ memory, at }: Tables, number: number): Kernel =>
  workerOn(memory, at, number, []).kernel
/** Programs beside the page and its Workers. */
export const besideOf = ({ memory, at }: Tables): Beside => new Beside(memory, at)
