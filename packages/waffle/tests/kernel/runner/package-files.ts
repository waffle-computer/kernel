/**
 * What the package has to have before a run, made again unless it comes from this source: a checkout may still have older files. The
 * writers of answers use this too, so it doesn't load the suites, some of which put another clock in place.
 */
import type { Job } from "./command.ts"
import { Engine } from "./names.ts"
import { PACKAGE } from "./places.ts"

export const PackageScript = {
  /** The kernel that a page gets. Direct scripts and all worlds of the tests take it from there too. */
  KERNEL: "scripts/build-kernel-files.ts",
  ALL: "prepare.ts",
} as const
export type PackageScript = (typeof PackageScript)[keyof typeof PackageScript]

/** `undefined` when all jobs only ask Linux, which takes nothing from the package. */
export function packageScriptFor(
  jobs: readonly Job[],
  usesPackage: (suite: string) => boolean,
): PackageScript | undefined {
  if (jobs.every(({ engine }) => engine === Engine.Linux)) return undefined
  return jobs.some(({ suite }) => usesPackage(suite)) ? PackageScript.ALL : PackageScript.KERNEL
}
export async function buildPackage(script: PackageScript): Promise<void> {
  // `prepare.ts` does this itself. A new number in TypeScript has to reach Rust before the core is built.
  if (script === PackageScript.KERNEL && process.env.WAFFLE_KERNEL_PREBUILT !== "1")
    await Bun.$`bun tooling/kernel-tables.ts`.cwd(PACKAGE).quiet()
  await Bun.$`bun ${script}`.cwd(PACKAGE).quiet()
}
