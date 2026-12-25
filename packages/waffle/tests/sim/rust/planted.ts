/** What is different in the kernel's core in Rust when the simulator runs it. */
import { join } from "node:path"
import type { Mutant, SuiteMutant } from "../engine.ts"
import { LockProperty } from "../lock/properties.ts"

export const CRATES = join(import.meta.dir, "../../../../../crates/kernel")
export const RustSource = {
  LOCK: join(CRATES, "ground/src/lock.rs"),
} as const

/** As `few-spins` in `lock/changes.ts`. */
export const RUST_CHANGES: readonly Mutant[] = [
  {
    name: "few-spins-in-rust",
    file: RustSource.LOCK,
    find: "const SPINS: u32 = 200;\n",
    replace: "const SPINS: u32 = 3;\n",
  },
]
/**
 * `find` is one or more whole statements, or an expression that can stand in parentheses, and `replace` is what stands there
 * instead. One module has all of them, and is told with its start which one counts.
 */
export const RUST_FAULTS: readonly SuiteMutant[] = [
  {
    name: "told-to-stop-and-takes-the-lock",
    caughtBy: LockProperty.ALONE,
    file: RustSource.LOCK,
    find: "    if life(worker) & store::IS_RETIRED != 0 {\n        release_for(mine);\n        return false;\n    }\n",
    replace: "",
  },
  {
    name: "told-to-stop-and-tidies-up-under-the-lock",
    caughtBy: LockProperty.ALONE,
    file: RustSource.LOCK,
    find: "is_owned_as(mine) && may_keep(worker, mine)",
    replace: "is_owned_as(mine)",
  },
]
