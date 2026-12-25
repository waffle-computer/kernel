/** Which programs there are, and where their bytes come from. */
import type { Runtime } from "../../../runtime.ts"
import type { DefineProgramPackage, InstallPrograms } from "../types/programs.ts"
import { Catalog } from "./catalog/catalog.ts"
import { definePackage } from "./catalog/definition.ts"
import { registering } from "./catalog/registration.ts"
import { notBuilt, refuse } from "./not-built.ts"
import type { Page } from "./page.ts"

export type CatalogApi = Pick<Runtime, "programs" | "registerProgram" | "registerAdapter">
/** Options that this group will read. */
export const CATALOG_OPTIONS = ["memoryGroups"] as const

/** By a runtime's `programs`, because a runtime can be wrapped in another object. */
const catalogs = new WeakMap<object, Catalog>()

export function catalogOf(page: Page): CatalogApi {
  const { programs = {} } = page.options
  refuse(programs, ["launcher"])
  const catalog = new Catalog(page, programs)
  page.installed = catalog.installed
  catalogs.set(catalog.view, catalog)
  page.ending.onClose(() => catalog.close())
  return {
    programs: catalog.view,
    registerProgram: registering(page, catalog),
    registerAdapter: notBuilt("registerAdapter"),
  }
}
export const installPrograms: InstallPrograms = async (runtime, packages, options) => {
  if (runtime.disposed) throw new Error("Runtime is disposed")
  const catalog = catalogs.get(runtime.programs)
  if (!catalog) throw new TypeError("installPrograms needs a runtime of createRuntime()")
  return catalog.install(packages, options)
}
export const defineProgramPackage: DefineProgramPackage = definePackage
