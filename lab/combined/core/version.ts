/** The versions of the five calls, and which one programs get. */
import { rust, rustChecked } from "../../core-rust/version.ts"
import { fastChecked } from "./checked.ts"
import { fast } from "./fast.ts"
import { general, type Version } from "./five.ts"

const versions: readonly Version[] = [general, fast, fastChecked, rust, rustChecked]
/** By name, or the one that `LAB_FIVE` names when this is built or run. */
export function versionOf(name = process.env.LAB_FIVE || general.name): Version {
  const found = versions.find((version) => version.name === name)
  if (!found) throw new Error(`no version ${name}`)
  return found
}
