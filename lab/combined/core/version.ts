/** The versions of the five calls, and which one programs get. */
import { rust, rustChecked } from "../../core-rust/version.ts"
import { general, type Version } from "./five.ts"

const versions: readonly Version[] = [rust, rustChecked, general]
/** By name, or the one that `LAB_FIVE` names when this is built or run. */
export function versionOf(name = process.env.LAB_FIVE || general.name): Version {
  const found = versions.find((version) => version.name === name)
  if (!found) throw new Error(`no version ${name}`)
  return found
}
