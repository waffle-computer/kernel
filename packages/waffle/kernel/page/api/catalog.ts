/** Which programs there are, and where their bytes come from. */
import type { Runtime } from "../../../runtime.ts"
import type { DefineProgramPackage, InstallPrograms } from "../types/programs.ts"
import { Adapters } from "./catalog/adapters.ts"
import { Catalog } from "./catalog/catalog.ts"
import { definePackage } from "./catalog/definition.ts"
import { registering } from "./catalog/registration.ts"
import { refuse } from "./not-built.ts"
import type { Page } from "./page.ts"

export type CatalogApi = Pick<Runtime, "programs" | "registerProgram" | "registerAdapter">
/** Options that this group will read. */
export const CATALOG_OPTIONS = ["memoryGroups"] as const

/** By a runtime's `programs`, because a runtime can be wrapped in another object. */
const catalogs = new WeakMap<object, Catalog>()

/** `isInPage`: not in Node or Bun. */
export function catalogOf(page: Page, isInPage: boolean): CatalogApi {
  const { programs = {} } = page.options
  refuse(programs, ["launcher"])
  const catalog = new Catalog(page, programs)
  const adapters = new Adapters(page.ending, isInPage)
  page.installed = catalog.installed
  catalogs.set(catalog.view, catalog)
  page.ending.onClose(() => catalog.close())
  return {
    programs: catalog.view,
    registerProgram: registering(page, catalog, adapters),
    registerAdapter: adapters.register,
  }
}
export const installPrograms: InstallPrograms = async (runtime, packages, options) => {
  if (runtime.disposed) throw new Error("Runtime is disposed")
  const catalog = catalogs.get(runtime.programs)
  if (!catalog) throw new TypeError("installPrograms needs a runtime of createRuntime()")
  return catalog.install(packages, options)
}
export const defineProgramPackage: DefineProgramPackage = definePackage
