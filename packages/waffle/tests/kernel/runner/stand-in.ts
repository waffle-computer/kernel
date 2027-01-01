/**
 * The page's code imports `kernel/core/kernel-build.ts`, which comes with a build of the kernel. In a fresh checkout there is none yet,
 * and then nothing can be imported that reaches it, not even the list of suites. This writes a file for the time until a build, which
 * takes its place because it stands for no source. A program that loads such things before it builds, or that never builds, calls it first.
 */
import { writeFileSync } from "node:fs"
import { join } from "node:path"

const CORE = join(import.meta.dir, "../../../kernel/core")
const STAND_IN = `// Made by packages/waffle/tests/kernel/runner/stand-in.ts until the kernel is built. Do not edit.
export const KERNEL_BUILD = "none"
`
export function standInForBuild(folder = CORE): void {
  try {
    writeFileSync(join(folder, "kernel-build.ts"), STAND_IN, { flag: "wx" })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
  }
}
if (import.meta.main) standInForBuild()
