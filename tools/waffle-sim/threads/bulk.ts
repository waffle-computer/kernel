/** Copies of many elements at once, to the memory under test or from it. */
import { C } from "./control.ts"
import { type Op, realm } from "./realm.ts"

/** Does the copy from one element up to another. */
export type Part = (from: number, to: number) => void
/** Where an element of the copy begins, in words of the memory. A byte may begin in the middle of one. */
export type Place = (element: number) => number

const halvesOf = (count: number): readonly (readonly [from: number, to: number])[] => {
  if (count <= 1) return [[0, count]]
  const middle = count >> 1
  return [
    [0, middle],
    [middle, count],
  ]
}
/**
 * Others may find a copy half done, also for longer when the actor is put aside there. A browser makes it in one call of its own
 * code, so nobody ends between the halves, and nobody's code is cut off there.
 */
export function copyMany(
  op: Op.READ_MANY | Op.WRITE_MANY,
  id: number,
  placeOf: Place,
  count: number,
  part: Part,
): void {
  const { baton } = realm
  if (count <= 0) return
  if (realm.isQuiet(id, Math.floor(placeOf(0)))) return part(0, count)
  for (const [from, to] of halvesOf(count)) {
    if (from === 0) baton.step(C.PLAIN_ODDS)
    else baton.stepInside(C.PLAIN_ODDS)
    part(from, to)
    const address = Math.floor(placeOf(from))
    realm.sawMany(op, id, address, Math.ceil(placeOf(to)) - address)
  }
}
