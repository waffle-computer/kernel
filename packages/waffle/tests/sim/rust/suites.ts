/** The suites and lists of orders that also run on the kernel's core in Rust. */
import type { AnySuite, SuiteMutant, ThreadSuite } from "../engine.ts"
import { livesSearchesOf } from "../lock/lives/orders.ts"
import { lockLives } from "../lock/lives/suite.ts"
import type { Search } from "../lock/scripted.ts"
import { kernelInRust } from "./build.ts"
import { RUST_CHANGES, RUST_FAULTS } from "./planted.ts"

/** With the same plans, rules and program. Only the core is another one, and the faults are planted there. */
const inRust = <Plan>(
  suite: ThreadSuite<Plan>,
  mutants: readonly SuiteMutant[],
): ThreadSuite<Plan> => ({
  ...suite,
  name: `${suite.name}-in-rust`,
  mutants,
  changes: suite.changes.concat(RUST_CHANGES),
  wasm: kernelInRust,
})

export const lockLivesInRust = inRust(lockLives, RUST_FAULTS)
/** They need Rust's compiler, so they only run when somebody asks for them by name. */
export const rustSuites: readonly AnySuite[] = [lockLivesInRust]

const lives = livesSearchesOf(lockLivesInRust)
export const rustSearches = {
  "last-win-in-rust": lives["last-win"],
  "tidies-after-last-win-in-rust": lives["tidies-after-last-win"],
  "frees-after-stop-in-rust": lives["frees-after-stop"],
} satisfies Readonly<Record<string, Search>>
