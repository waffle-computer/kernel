/** `runtime.registerProgram`: one program without a package. */
import type { PackageProgram, ProgramDefinition } from "../../types/programs.ts"
import { NotBuiltYet } from "../not-built.ts"
import type { Page } from "../page.ts"
import type { Adapters } from "./adapters.ts"
import type { Installer } from "./installer.ts"
import { bytesFrom } from "./loads.ts"

/** The file is there as soon as a command looks for it, and gets its contents when it is first run. Its release takes the file away again. */
export const registering =
  (page: Page, installer: Installer, adapters: Adapters) =>
  (path: string, definition: ProgramDefinition): (() => void) => {
    const { adapter, script, source, prepared, onLoad } = definition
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
    const known = adapter === undefined ? undefined : adapters.of(adapter)
    const { placed, release } = installer.register(program, hear, known)
    page.installed = Promise.all([page.installed, placed])
    return release
  }
