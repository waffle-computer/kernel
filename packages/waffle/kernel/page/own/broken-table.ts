/** What the app hears of a system whose tables are broken. */
import { BrokenTable } from "../../core.ts"
import { BROKEN_PLACES } from "./broken-places.ts"

export function brokenTable(place: number, row: number): BrokenTable {
  const name = BROKEN_PLACES[place] ?? `place ${place}`
  return new BrokenTable(`Broken kernel table: ${row === 0 ? name : `${name} at row ${row}`}`)
}
