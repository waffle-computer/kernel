/** One case with the core in Rust alone, in this process or Worker. */
import { stopClocks } from "./clocks.ts"
import { CASES } from "../compare/cases.ts"
import type { Version } from "../compare/side.ts"
import { tell, type Told } from "../compare/written.ts"
import type { BytesOf } from "../core.ts"
import { Core } from "../core/builds.ts"
import { answered, chooseCore, tallies } from "../core/version.ts"
import { answering } from "../world.ts"

let version: Promise<Version> | undefined
async function inRust(bytesOf: BytesOf): Promise<Version> {
  stopClocks()
  await chooseCore(Core.CHECKED, bytesOf)
  return { name: "Rust", core: { ...answering }, answered }
}
/** `bytesOf` gets a file of the built core. */
export async function tellInRust(name: string, bytesOf: BytesOf): Promise<Told> {
  // Each Worker of each try has one.
  tallies.length = 0
  return tell(CASES.get(name)!, await (version ??= inRust(bytesOf)))
}
