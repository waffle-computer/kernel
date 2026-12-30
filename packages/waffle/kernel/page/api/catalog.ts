/** Which programs there are, and where their bytes come from. */
import type { Runtime } from "../../../runtime.ts"
import type { DefineProgramPackage, InstallPrograms } from "../types/programs.ts"
import { Adapters } from "./catalog/adapters.ts"
import { Catalog } from "./catalog/catalog.ts"
import { definePackage } from "./catalog/definition.ts"
import { registering } from "./catalog/registration.ts"
import type { Page } from "./page.ts"

export type CatalogApi = Pick<Runtime, "programs" | "registerProgram" | "registerAdapter">
/** Options that this group will read. */
export const CATALOG_OPTIONS = ["memoryGroups"] as const

/** By a runtime's `programs`, because a runtime can be wrapped in another object. */
const catalogs = new WeakMap<object, Catalog>()

/** `isInPage`: not in Node or Bun. */
export function catalogOf(page: Page, isInPage: boolean): CatalogApi {
  const catalog = new Catalog(page)
  const adapters = new Adapters(page.ending, isInPage)
  page.installed = catalog.installed
  catalogs.set(catalog.view, catalog)
  // The last one is done first, and each is done whatever went wrong before it.
  page.ending.onClose(() => catalog.endLoads())
  page.ending.onClose(() => catalog.removeAll())
  return {
    programs: catalog.view,
    registerProgram: registering(page, catalog, adapters),
    registerAdapter: adapters.register,
  }
}
export const installPrograms: InstallPrograms = async (runtime, packages, options) => {
  const catalog = catalogs.get(runtime.programs)
  if (!catalog) throw new TypeError("installPrograms needs a runtime of createRuntime()")
  catalog.mustGoOn()
  return catalog.install(packages, options)
}
export const defineProgramPackage: DefineProgramPackage = definePackage
