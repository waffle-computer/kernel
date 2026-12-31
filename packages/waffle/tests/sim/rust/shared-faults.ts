import { join } from "node:path"
import { fault } from "../lock/changes.ts"
import { LockProperty } from "../lock/properties.ts"
import type { AnySuite, SuiteMutant } from "../engine.ts"

/** These mistakes change the host around both cores. Run the same witnesses with Rust doing the work. */
export function sharedFaults(suite: AnySuite, ...names: readonly string[]): SuiteMutant[] {
  return names.map((name) => {
    const fault = suite.mutants.find((one) => one.name === name)
    if (!fault) throw new Error(`${suite.name} has no fault ${name}`)
    return fault
  })
}

/** Miss both wakes during recovery. Either the release after take_over or the wake after burial can wake the next waiter. */
export const silentRecovery = fault(
  "undone-and-nobody-told",
  LockProperty.WOKEN,
  join(import.meta.dir, "../lock/turns/page-in-rust.ts"),
  "    this.kernel = pageInRust(memories[0]!, AT, wasm)\n",
  `    const { core } = wasm.codes
    let recovering = false
    const sim = { ...core.sim, notify: (...args) => recovering ? 0 : core.sim.notify(...args) }
    this.kernel = pageInRust(memories[0]!, AT, { ...wasm, codes: { ...wasm.codes, core: { ...core, sim } } })
    const recover = this.recover.bind(this)
    this.recover = async (who) => {
      recovering = true
      try {
        return await recover(who)
      } finally {
        recovering = false
      }
    }
`,
)
