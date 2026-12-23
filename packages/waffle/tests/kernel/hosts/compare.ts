/** One case of the comparison in this process or Worker, with the TypeScript core as the measure and the Rust core beside it. */
import { type BytesOf } from "../../../../../lab/core-rust/load.ts"
import { chooseCore } from "../../../../../lab/core-rust/version.ts"
import { CASES } from "../compare/cases.ts"
import { type Compared, compareCase } from "../compare/compare.ts"
import type { Version } from "../compare/side.ts"
import { answering, stopClock } from "../world.ts"

/** The build that runs JavaScript before each of its changes. */
const STEPPED = "rust-checked"
let versions: Promise<readonly [Version, Version]> | undefined

async function bothVersions(bytesOf: BytesOf): Promise<readonly [Version, Version]> {
  stopClock()
  const typescript = { ...answering }
  await chooseCore(STEPPED, bytesOf)
  return [
    { name: "TypeScript", core: typescript },
    { name: "Rust", core: { ...answering } },
  ]
}
/** `bytesOf` gets a file of the built core. */
export async function compareBoth(name: string, bytesOf: BytesOf): Promise<Compared> {
  return compareCase(CASES.get(name)!, await (versions ??= bothVersions(bytesOf)))
}
