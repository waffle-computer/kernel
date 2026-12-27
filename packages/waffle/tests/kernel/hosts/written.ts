/** One case with the core in Rust alone, in this process or Worker. */
import { stopClocks } from "./clocks.ts"
import { CASES } from "../compare/cases.ts"
import { unnoticed } from "../compare/noticed.ts"
import type { Version } from "../compare/side.ts"
import { tell, type Told } from "../compare/written.ts"
import type { BytesOf } from "../core.ts"
import { Core } from "../core/builds.ts"
import { chooseCore, tallies } from "../core/version.ts"
import { answering } from "../world.ts"

let version: Promise<Version> | undefined
async function inRust(bytesOf: BytesOf): Promise<Version> {
  stopClocks()
  await chooseCore(Core.CHECKED, bytesOf)
  return { name: "Rust", core: { ...answering }, answered: () => 0 }
}
/** `bytesOf` gets a file of the built core. */
export async function tellInRust(name: string, bytesOf: BytesOf): Promise<Told> {
  // Each Worker of each try has one.
  tallies.length = 0
  return tell(CASES.get(name)!, await (version ??= inRust(bytesOf)))
}
/** What such a case could get wrong in one word, and its answer would be the same. */
export async function unnoticedInRust(
  name: string,
  bytesOf: BytesOf,
): ReturnType<typeof unnoticed> {
  tallies.length = 0
  return unnoticed(await (version ??= inRust(bytesOf)), CASES.get(name)!)
}
