/** Copies of many elements at once, to the memory under test or from it. */
import { C } from "./control.ts"
import { type Op, realm } from "./realm.ts"

/** Does the copy from one element up to another. */
export type Part = (from: number, to: number) => void

const halvesOf = (count: number): readonly (readonly [from: number, to: number])[] => {
  if (count <= 1) return [[0, count]]
  const middle = count >> 1
  return [
    [0, middle],
    [middle, count],
  ]
}
/**
 * Others may find a copy half done. But the browser makes it in one call of its own code and ends nobody in there, so that it never
 * stays like that.
 */
export function copyMany(
  op: Op.READ_MANY | Op.WRITE_MANY,
  id: number,
  address: number,
  count: number,
  part: Part,
): void {
  const { baton } = realm
  if (count <= 0) return
  if (realm.isQuiet(id, address)) return part(0, count)
  for (const [from, to] of halvesOf(count)) {
    if (from === 0 || !baton.isLast) baton.step(C.PLAIN_ODDS)
    part(from, to)
    realm.saw(op, id, address, to - from)
  }
}
