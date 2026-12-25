/** Which programs there are, and where their bytes come from. */
import type { Runtime } from "../../../runtime.ts"
import type { DefineProgramPackage, InstallPrograms } from "../types/programs.ts"
import { Adapters } from "./catalog/adapters.ts"
import { Collection } from "./catalog/collection.ts"
import { definePackage } from "./catalog/definition.ts"
import { Installer } from "./catalog/installer.ts"
import { registering } from "./catalog/registration.ts"
import { refuse } from "./not-built.ts"
import type { Page } from "./page.ts"

export type CatalogApi = Pick<Runtime, "programs" | "registerProgram" | "registerAdapter">
/** Options that this group will read. */
export const CATALOG_OPTIONS = ["memoryGroups"] as const

/** By a runtime's `programs`, because a runtime can be wrapped in another object. */
const installers = new WeakMap<object, Installer>()

/** `isInPage`: not in Node or Bun. */
export function catalogOf(page: Page, isInPage: boolean): CatalogApi {
  const { programs = {} } = page.options
  refuse(programs, ["launcher"])
  const installer = new Installer(page)
  const adapters = new Adapters(page.ending, isInPage)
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
    registerProgram: registering(page, installer, adapters),
    registerAdapter: adapters.register,
  }
}
export const installPrograms: InstallPrograms = async (runtime, packages, options) => {
  if (runtime.disposed) throw new Error("Runtime is disposed")
  const installer = installers.get(runtime.programs)
  if (!installer) throw new TypeError("installPrograms needs a runtime of createRuntime()")
  return installer.install(packages, options)
}
export const defineProgramPackage: DefineProgramPackage = definePackage
