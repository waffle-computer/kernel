import { expect, test } from "bun:test"
import { Unreadable } from "../../../store/disk/disk-file.ts"
import { excessOf } from "../../../store/disk/excess.ts"
import type { Missing } from "../../../store/disk/tree.ts"

/** What becomes of a node that a tree lacks. `below`: so many nodes are under it. */
interface Lost {
  readonly block: number
  readonly below: number
  readonly isDamaged: boolean
}
/** A node at the bottom of the tree, and one above others. */
const BELOW = [0, 2]
const sizeOf = (nodes: readonly Lost[]): number =>
  nodes.reduce((sum, { below }) => sum + 1 + below, 0)
const missing = (nodes: readonly Lost[]): Missing => {
  const [damaged, unread] = [true, false].map((is) =>
    nodes.filter(({ isDamaged }) => isDamaged === is).map(({ block }) => block),
  ) as [number[], number[]]
  const whys = unread.map((block) => [block, new Unreadable(block, "not now")] as const)
  return { count: sizeOf(nodes), damaged, unread: new Map(whys) }
}

/** Each of these nodes is damaged, can't be read, or is there. */
function* choices(blocks: readonly number[]): Generator<Lost[]> {
  const [block, ...others] = blocks
  if (block === undefined) return yield []
  for (const rest of choices(others)) {
    yield rest
    for (const isDamaged of [true, false])
      for (const below of BELOW) yield [{ block, below, isDamaged }, ...rest]
  }
}
/** Every way in which the device can give some of the nodes later. A node comes back with all or with nothing below it. */
function* later(one: readonly Lost[], other: readonly Lost[]): Generator<number> {
  const nodes = new Map(one.concat(other).map((node) => [node.block, node]))
  const waiting = Array.from(nodes.values()).filter(({ isDamaged }) => !isDamaged)
  for (let given = 0; given < 1 << waiting.length; given++) {
    const back = new Set(waiting.filter((_, i) => given & (1 << i)).map(({ block }) => block))
    const left = [one, other].map((all) => sizeOf(all.filter(({ block }) => !back.has(block))))
    yield left[0]! - left[1]!
  }
}

interface Pair {
  readonly one: readonly Lost[]
  readonly other: readonly Lost[]
}
/** Node 1 is in both trees, and the others are in one of them. */
const PAIRS = Array.from(choices([1, 2, 3, 4, 5]), (nodes): Pair => {
  const without = (...blocks: readonly number[]): readonly Lost[] =>
    nodes.filter(({ block }) => !blocks.includes(block))
  return { one: without(4, 5), other: without(2, 3) }
})
const isOpen = ({ one, other }: Pair): boolean =>
  one.concat(other).some(({ block, isDamaged }) => block !== 1 && !isDamaged)

test("how much more a tree lacks stays between what it says, whatever comes back later", () => {
  expect(PAIRS.length).toBe(3125)
  for (const pair of PAIRS) {
    const { one, other } = pair
    const { now, least, most, unread } = excessOf(missing(one), missing(other))
    const found = Array.from(later(one, other))
    expect(now).toBe(found[0]!)
    expect(least).toBeLessThanOrEqual(Math.min(...found))
    expect(most).toBeGreaterThanOrEqual(Math.max(...found))
    expect([least < most, unread !== undefined]).toEqual([isOpen(pair), isOpen(pair)])
  }
})
test("it says so exactly when nothing is below the nodes", () => {
  const flat = PAIRS.filter(({ one, other }) => one.concat(other).every(({ below }) => below === 0))
  expect(flat.length).toBe(243)
  for (const { one, other } of flat) {
    const { least, most } = excessOf(missing(one), missing(other))
    const found = Array.from(later(one, other))
    expect([least, most]).toEqual([Math.min(...found), Math.max(...found)])
  }
})
