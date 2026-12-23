/** Which programs there are, and where their bytes come from. */
import type {
  defineProgramPackage as DefineProgramPackage,
  installPrograms as InstallPrograms,
} from "../../../programs/index.ts"
import type { Runtime } from "../../../runtime.ts"
import { notBuilt, notBuiltLater } from "./not-built.ts"
import type { Page } from "./page.ts"

export type CatalogApi = Pick<Runtime, "programs" | "registerProgram" | "registerAdapter">
/** Options that this group will read. */
export const CATALOG_OPTIONS = ["programs", "preparedReceipts", "memoryGroups"] as const

export function catalogOf(page: Page): CatalogApi {
  const programs: Runtime["programs"] = {
    ready: page.started.then(() => {}),
    path: [],
    onDemand: notBuiltLater("programs.onDemand"),
    preload: notBuiltLater("programs.preload"),
    get: notBuilt("programs.get"),
    status: notBuilt("programs.status"),
    forEach: notBuilt("programs.forEach"),
    [Symbol.iterator]: notBuilt("programs"),
  }
  // Whoever doesn't ask need not hear of it.
  programs.ready.catch(() => {})
  return {
    programs,
    registerProgram: notBuilt("registerProgram"),
    registerAdapter: notBuilt("registerAdapter"),
  }
}
export const installPrograms: typeof InstallPrograms = notBuiltLater("installPrograms")
export const defineProgramPackage: typeof DefineProgramPackage = notBuilt("defineProgramPackage")
