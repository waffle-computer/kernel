/** Whether a directory can't go because of a volume, with the core in TypeScript. Rust tells it with its look, see `FactsHave.VOLUMES`. */
import { type Files, MountField, mountRow, volumesOf } from "../../../core.ts"

/** Whether the directory in this row is the top of a mounted volume, or has one below it. Not when it has no path any more. */
export function hasVolumes(files: Files, row: number): boolean {
  const { w } = files
  const path = files.pathOf(row)
  if (typeof path === "number") return false
  const above = path === "/" ? path : `${path}/`
  const isIn = (volume: number): boolean =>
    `${files.pathOf(w[mountRow(volume) + MountField.ROOT]!)}/`.startsWith(above)
  return volumesOf(w).some(isIn)
}
