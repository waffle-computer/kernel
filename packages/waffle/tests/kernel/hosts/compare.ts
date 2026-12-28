/** One case of the comparison in this process or Worker, with the TypeScript core as the measure and the Rust core beside it. */
import { realNow, still } from "../core/still-clock.ts"
import { sharedNow } from "../../../store/clock.ts"
import { CASES } from "../compare/cases.ts"
import { type Compared, compareCase } from "../compare/compare.ts"
import type { Version } from "../compare/side.ts"
import type { BytesOf } from "../core.ts"
import { Core } from "../core/builds.ts"
import { chooseCore, tallies } from "../core/version.ts"
import { answering, clock, stopClock } from "../world.ts"

// The store has captured its clock. The runner measures elapsed time on the real one.
performance.now = realNow

let versions: Promise<readonly [Version, Version]> | undefined

const answered = (): number => tallies.reduce((sum, { taken }) => sum + taken, 0)

async function bothVersions(bytesOf: BytesOf): Promise<readonly [Version, Version]> {
  stopClock()
  still.now = () => clock.now
  if (sharedNow() !== clock.now) throw new Error("Load still-clock before the kernel for compare")
  await chooseCore(Core.TYPESCRIPT, bytesOf)
  const typescript = { ...answering }
  await chooseCore(Core.CHECKED, bytesOf)
  return [
    { name: "TypeScript", core: typescript },
    { name: "Rust", core: { ...answering }, answered },
  ]
}
/** `bytesOf` gets a file of the built core. */
export async function compareBoth(name: string, bytesOf: BytesOf): Promise<Compared> {
  // Each Worker of each try has one.
  tallies.length = 0
  return compareCase(CASES.get(name)!, await (versions ??= bothVersions(bytesOf)))
}
