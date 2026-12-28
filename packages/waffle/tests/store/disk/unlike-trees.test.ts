import { expect, test } from "bun:test"
import { Damaged } from "../../../store/disk/damage.ts"
import { Item as Kind } from "../../../store/disk/items.ts"
import { TreeNode } from "../../../store/disk/node.ts"
import { Tree } from "../../../store/disk/tree.ts"

/**
 * A tree is saved. The same changes then go to that tree in memory, and to one that a start reads from the disk. The two needn't be built
 * alike, so the first one can give up a node that the second one still has. When those blocks are written over, the second one has to
 * notice every node that it lacks.
 */

const STORIES = 4000

interface Random {
  below(end: number): number
  chance(share: number): boolean
  one<T>(all: readonly T[]): T
}
function randomFrom(seed: number): Random {
  let state = Math.imul(seed + 1, 0x9e3779b1) >>> 0
  const next = (): number => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), state | 1)
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32
  }
  const below = (end: number): number => Math.floor(next() * end)
  return {
    below,
    chance: (share) => next() < share,
    one: (all) => all[below(all.length)]!,
  }
}

class Blocks {
  readonly held = new Map<number, Int32Array>()
  private next = 1
  readonly read = (block: number): Int32Array => {
    const words = this.held.get(block)
    if (!words) throw new Damaged(`block ${block}`)
    return words.slice()
  }
  /** Returns the top. */
  save(tree: Tree): TreeNode {
    const { root } = tree.snapshot()
    for (const node of tree.unwritten(root)) {
      const block = this.next++
      tree.settled(node, block, 1)
      this.held.set(block, node.words.slice())
    }
    return root
  }
}
const blocksOf = (tree: Tree): Set<number> => {
  const blocks = new Set<number>()
  tree.each(({ block }) => void blocks.add(block))
  return blocks
}
/** Every key, or nothing when a node isn't there. */
function keysOf(tree: Tree): string | undefined {
  const keys: string[] = []
  try {
    tree.scan(0, 0, 0, (...[file, kind, arg]) => keys.push(`${file} ${kind} ${arg}`) > 0)
  } catch (error) {
    if (error instanceof Damaged) return undefined
    throw error
  }
  return keys.join("\n")
}

type Change = (tree: Tree) => void
function put(tree: Tree, file: number, kind: number, arg: number, length: number): void {
  tree.put(file, kind, arg, length)
  tree.words.fill(1, tree.at, tree.at + length)
}
function drop(tree: Tree, file: number): void {
  while (tree.seek(file, Kind.INODE, 1)) tree.remove(file, tree.kind, tree.arg)
  tree.remove(file, Kind.INODE, 0)
}
/** The files of one story, with how many items of contents each has. */
class Files {
  private readonly items = new Map<number, number>()
  constructor(private readonly random: Random) {}
  get all(): number[] {
    return Array.from(this.items.keys()).toSorted((a, b) => a - b)
  }
  has(file: number): boolean {
    return this.items.has(file)
  }
  add(file: number): Change {
    this.items.set(file, 0)
    return this.grow(file, 2)
  }
  grow(file: number, length: number): Change {
    const arg = this.items.get(file)!
    this.items.set(file, arg + 1)
    return (tree) => {
      put(tree, file, Kind.INODE, 0, 20)
      put(tree, file, Kind.BLOCKS, arg, length)
    }
  }
  drop(file: number): Change {
    this.items.delete(file)
    return (tree) => drop(tree, file)
  }
  /** Some of the files go, so that nodes have room. */
  thinOut(count: number): Change[] {
    const { random } = this
    const changes: Change[] = []
    for (let from = 1; from < count; from += 10 + random.below(25)) {
      const share = random.one([0, 0, 0.4, 0.6, 0.8])
      const some = Array.from({ length: 30 }, (_, i) => from + i)
      for (const file of some)
        if (this.has(file) && random.chance(share)) changes.push(this.drop(file))
    }
    return changes
  }
  /** One of these files grows, and those before it go. */
  turn(growing: readonly number[]): Change[] {
    const { random } = this
    const file = random.one(growing)
    const length = this.has(file) ? 1 + random.below(3) : 0
    const grown = Array.from({ length }, () => this.grow(file, random.one([65, 65, 128, 30])))
    const { all } = this
    const from = Math.max(0, all.indexOf(file) - 1 - random.below(12))
    if (!random.chance(0.8)) return grown
    const to = random.chance(0.7) ? all.indexOf(file) : from + random.below(30)
    const goes = all.slice(from, Math.max(from, to)).filter((other) => other !== file)
    return grown.concat(goes.map((other) => this.drop(other)))
  }
}

/** Whether the start lacks a node, and whether it says so. */
function story(seed: number) {
  const random = randomFrom(seed)
  const files = new Files(random)
  const blocks = new Blocks()
  const tree = new Tree(blocks.read, TreeNode.empty(0), 1)
  const count = 120 + random.below(200)
  const first = Array.from({ length: count }, (_, i) => files.add(i + 1)).concat(
    files.thinOut(count),
  )
  const growing = Array.from({ length: 1 + random.below(5) }, () => random.one(files.all))
  for (const file of growing)
    for (let i = 1 + random.below(3); i > 0; i--) first.push(files.grow(file, 2))
  for (const change of first) change(tree)
  const { block, sum, level } = blocks.save(tree)
  const again = new Tree(blocks.read, Tree.root(blocks.read, block, sum, level), tree.nodes)
  const later = Array.from({ length: 1 + random.below(8) }, () => files.turn(growing)).flat()
  for (const change of later) {
    change(tree)
    change(again)
  }
  blocks.save(tree)
  const used = blocksOf(tree)
  for (const one of blocks.held.keys()) if (!used.has(one)) blocks.held.delete(one)
  const isWhole = again.isWhole((one) => used.has(one))
  return { isWhole, hasAll: keysOf(again) === keysOf(tree) }
}
test("a start notices each node that it lacks because the newest tree has given it up", () => {
  let lacking = 0
  for (let seed = 0; seed < STORIES; seed++) {
    const { isWhole, hasAll } = story(seed)
    expect([seed, isWhole]).toEqual([seed, hasAll])
    if (!hasAll) lacking++
  }
  // Without any such story this says nothing.
  expect(lacking).toBeGreaterThan(0)
}, 120_000)
