/** Which programs there are, and where their bytes come from. */
import type {
  defineProgramPackage as DefineProgramPackage,
  installPrograms as InstallPrograms,
} from "../../../programs/index.ts"
import type { Runtime } from "../../../runtime.ts"
import { Collection } from "./catalog/collection.ts"
import { definePackage } from "./catalog/definition.ts"
import { Installer } from "./catalog/installer.ts"
import { registering } from "./catalog/registration.ts"
import { notBuilt, NotBuiltYet, refuse } from "./not-built.ts"
import type { Page } from "./page.ts"

export type CatalogApi = Pick<Runtime, "programs" | "registerProgram" | "registerAdapter">
/** Options that this group will read. A program is known by its hash, and nobody can add one to the known ones yet. */
export const CATALOG_OPTIONS = ["preparedReceipts", "memoryGroups"] as const

/** By a runtime's `programs`, because a runtime can be wrapped in another object. */
const installers = new WeakMap<object, Installer>()

export function catalogOf(page: Page): CatalogApi {
  const { programs = {} } = page.options
  refuse(programs, ["launcher"])
  const installer = new Installer(page)
  const collection = new Collection(page, installer, programs)
  page.installed = collection.installed
  installers.set(collection.view, installer)
  // The programs are over by then. What a package releases may be files, which are still there.
  page.ending.onClose(async () => {
    await installer.endWaiting()
    await collection.close()
    await installer.close()
  })
  return {
    programs: collection.view,
    registerProgram: registering(page, installer),
    registerAdapter: notBuilt("registerAdapter"),
  }
}
export const installPrograms: typeof InstallPrograms = async (runtime, packages, options) => {
  if (runtime.disposed) throw new Error("Runtime is disposed")
  const installer = installers.get(runtime.programs)
  if (!installer) throw new NotBuiltYet("installPrograms for a runtime of the old kernel")
  return installer.install(packages, options)
}
export const defineProgramPackage: typeof DefineProgramPackage = definePackage
