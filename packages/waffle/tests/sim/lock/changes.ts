/** What is different here from the code that ships, and the files in which faults are planted. */
import { join } from "node:path"
import type { Mutant, SuiteMutant, ThreadSuite } from "../engine.ts"
import { coreFile, kernelFile, tableFile } from "../disk/sources.ts"

const PACKAGE = join(import.meta.dir, "..", "..", "..")
export const Source = {
  LOCK: tableFile("lock.ts"),
  LAYOUT: kernelFile("tables", "store.ts"),
  WAIT: kernelFile("tables", "lock.ts"),
  DISK_STATE: tableFile("disk-state.ts"),
  STORE: tableFile("shared-store.ts"),
  KERNEL: coreFile("combined", "kernel", "kernel.ts"),
  BURIAL: kernelFile("page", "burial.ts"),
  /** The page's side there is written after `BURIAL`, and here after `System`. */
  TURNS: join(import.meta.dir, "turns", "turns-program.ts"),
  LIVES: join(import.meta.dir, "lives", "lives-program.ts"),
  INTRINSICS: join(PACKAGE, "proc", "intrinsics", "core.ts"),
} as const

export const change = (name: string, file: string, find: string, replace: string): Mutant => ({
  name,
  file,
  find,
  replace,
})
export const fault = (
  name: string,
  caughtBy: string,
  file: string,
  find: string,
  replace: string,
): SuiteMutant => ({ name, caughtBy, file, find, replace })

export const CHANGES: readonly Mutant[] = [
  // These numbers are chosen for speed only. With them most steps of a run would be looks at a lock that is taken, and an access
  // takes a microsecond here, so a writer would look for longer than it sleeps.
  change("few-spins", Source.LOCK, "const SPINS = 200\n", "const SPINS = 3\n"),
  change("few-looks-aside", Source.LOCK, "const ASIDE_SPINS = 2000\n", "const ASIDE_SPINS = 20\n"),
  // The way around a fault of JavaScriptCore, in which the simulator itself runs, wakes every sleeper now and then. That would
  // hide a wake that is missing. V8 and Gecko sleep without it.
  change(
    "sleep-as-in-chromium",
    Source.INTRINSICS,
    `export const isJavaScriptCore = /* @__PURE__ */ Object.hasOwn(
  /* @__PURE__ */ new Error(),
  "sourceURL",
)`,
    "export const isJavaScriptCore = false",
  ),
]
/** The lock looks for misuse in builds for tests only. Half of the seeds run without that, as users do. */
export interface Checked {
  readonly isChecked: boolean
}
export const checks: NonNullable<ThreadSuite<Checked>["globals"]> = {
  names: ["LOCK_CHECKS"],
  valuesFor: ({ isChecked }) => ({ LOCK_CHECKS: isChecked }),
}
