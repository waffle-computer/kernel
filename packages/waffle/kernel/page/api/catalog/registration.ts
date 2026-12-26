/** `runtime.registerProgram`: one program without a package. */
import { ProgramLoadKind } from "../../../../proc/types.ts"
import type { PackageProgram, ProgramDefinition } from "../../types/programs.ts"
import { tell } from "../../own/callbacks.ts"
import { NotBuiltYet } from "../not-built.ts"
import type { Page } from "../page.ts"
import type { Adapters } from "./adapters.ts"
import type { Catalog } from "./catalog.ts"
import type { Registered } from "./installer.ts"
import { plansOf } from "./plan.ts"
import { ownBytes } from "../../../../core/own-bytes.ts"

/**
 * The file is there as soon as a command looks for it, and gets its contents when it is first run. Its release takes the file away
 * again. It throws at once when something is wrong or the path is taken. Whatever goes wrong later, `onLoad` hears of it.
 */
export const registering =
  (page: Page, catalog: Catalog, adapters: Adapters) =>
  (path: string, definition: ProgramDefinition): (() => void) => {
    const { adapter, script, source, prepared, preload, onLoad } = definition
    if (script || !source) throw new NotBuiltYet("registerProgram with a script")
    // The page may change its own bytes later.
    const own = typeof source === "function" ? source : ownBytes(source)
    const program: PackageProgram = {
      path,
      source: async (signal) => (typeof own === "function" ? own(signal) : own),
      prepared,
    }
    page.ending.mustGoOn()
    const [plan] = plansOf([program])
    const known = adapter === undefined ? undefined : adapters.of(adapter)
    const { owners } = catalog
    owners.claim([path])
    const hear =
      onLoad && ((_: PackageProgram, state: Parameters<typeof onLoad>[0]) => onLoad(state))
    const enter = async (): Promise<Registered | undefined> => {
      try {
        const { installer } = await catalog.parts()
        return installer.register(plan!, hear, known)
      } catch (error) {
        owners.free([path])
        if (onLoad) tell(onLoad, { kind: ProgramLoadKind.ERROR, error })
        return undefined
      }
    }
    const entered = enter()
    const placed = entered.then((registered) => registered?.placed)
    page.installed = Promise.all([page.installed, placed])
    // `onLoad` hears of a failure, and the first start tries again.
    if (preload)
      placed
        .then(() => entered)
        .then((registered) => registered?.preload())
        .catch(() => {})
    return () => void entered.then((registered) => registered?.release())
  }
