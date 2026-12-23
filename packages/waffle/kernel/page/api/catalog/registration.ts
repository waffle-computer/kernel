/** `runtime.registerProgram`: one program without a package. */
import type { PackageProgram, ProgramDefinition } from "../../../../programs/index.ts"
import { NotBuiltYet } from "../not-built.ts"
import type { Page } from "../page.ts"
import type { Installer } from "./installer.ts"
import { bytesFrom } from "./loads.ts"

type Without<Definition> = Definition extends unknown ? Omit<Definition, "adapter"> : never
/** Without an adapter it is a program like any other. */
export type LaterProgram = Without<ProgramDefinition> & { readonly adapter?: string }

/** The file is there as soon as a command looks for it, and gets its contents when it is first run. Its release takes the file away again. */
export const registering =
  (page: Page, installer: Installer) =>
  (path: string, definition: LaterProgram): (() => void) => {
    const { adapter, script, source, prepared, onLoad } = definition
    if (adapter !== undefined) throw new NotBuiltYet("registerProgram with an adapter")
    if (script || !source) throw new NotBuiltYet("registerProgram with a script")
    // The page may change its own bytes later.
    const own = typeof source === "function" ? source : source.slice()
    const program: PackageProgram = {
      path,
      source: () => bytesFrom(typeof own === "function" ? own : () => own),
      prepared,
    }
    const hear =
      onLoad && ((_: PackageProgram, state: Parameters<typeof onLoad>[0]) => onLoad(state))
    const { placed, release } = installer.register(program, hear)
    page.installed = Promise.all([page.installed, placed])
    return release
  }
