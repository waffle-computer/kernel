// C programs that fork, linked against the real C library as a recipe links them.
import { execFileSync } from "node:child_process"
import { resolve } from "node:path"
import { ContinuationAbi } from "../packages/waffle/interrupt/continuation-abi.ts"
import { wasiBuildConfiguration, wasiSysrootCommand } from "./program-build-tools.ts"

const root = resolve(import.meta.dirname, "..")

/** The first call downloads and verifies the pinned sysroot. */
export function linkForkingProgram(output: string, source: string): void {
  const recipe = { root, waffle: resolve(root, "packages/waffle") }
  const [command, args] = wasiSysrootCommand(recipe)
  execFileSync(command, args)
  const { linker, sysroot, target, cFlags, cLinkFlags } = wasiBuildConfiguration(recipe, {
    forkProfile: ContinuationAbi.fork_profile,
  })
  execFileSync(
    linker,
    [`--target=${target}`, `--sysroot=${sysroot}`].concat(cFlags, cLinkFlags, [
      "-Wl,--max-memory=268435456",
      "-o",
      output,
      "-x",
      "c",
      "-",
    ]),
    { input: source },
  )
}
