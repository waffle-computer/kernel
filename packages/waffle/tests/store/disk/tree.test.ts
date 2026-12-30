import { expect, test } from "bun:test"
import { Record } from "../../../store/log/records.ts"
import { Damaged } from "../../../store/disk/damage.ts"
import { Index } from "../../../store/disk/index.ts"
import { Item as Kind } from "../../../store/disk/items.ts"
import { N, NODE_WORDS, SLOT_WORDS, TreeNode, VALUE_WORDS } from "../../../store/disk/node.ts"
import { type Snapshot, Tree } from "../../../store/disk/tree.ts"

function random(seed: number): (below: number) => number {
  let x = seed
  return (below) => {
    x = (Math.imul(x ^ (x >>> 15), 0x2c1b3c6d) + 0x9e3779b9) | 0
    return ((((x ^ (x >>> 13)) >>> 0) / 2 ** 32) * below) | 0
  }
}

/** Blocks that hold nodes. A block that was given back must not be read any more. */
class Blocks {
  readonly held = new Map<number, Int32Array>()
  private next = 10
  reads = 0
  readonly read = (block: number, sum: number): Int32Array => {
    const words = this.held.get(block)
    if (!words || sum !== block * 3) throw new Error(`block ${block} with sum ${sum} is not there`)
    this.reads++
    return words.slice()
  }
  write(node: TreeNode, tree: Tree): void {
    const block = this.next++
    this.held.set(block, node.words.slice())
    tree.settled(node, block, block * 3)
  }
}

type Item = [file: number, kind: number, arg: number, value: number[]]
const order = (a: Item, b: Item): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2]
function itemsOf(tree: Tree): Item[] {
  const items: Item[] = []
  tree.scan(
    0,
    0,
    0,
    (file, kind, arg, words, at, length) => (
      items.push([file, kind, arg, Array.from(words.subarray(at, at + length))]),
      true
    ),
  )
  return items
}
/** Every broken rule of the tree's shape. */
function broken(tree: Tree): string[] {
  const bad: string[] = []
  let nodes = 0
  let dirty = 0
  const visit = (node: TreeNode, isRoot: boolean): void => {
    nodes++
    if (node.block === 0) dirty++
    let live = 0
    let low = NODE_WORDS
    for (let i = 0; i < node.count; i++) {
      live += node.lengthAt(i)
      low = Math.min(low, node.valueAt(i))
      if (i > 0 && node.compare(i, node.fileAt(i - 1), node.kindAt(i - 1), node.argAt(i - 1)) <= 0)
        bad.push(`slot ${i} is out of order`)
    }
    if (live !== node.words[N.LIVE])
      bad.push(`values take ${live}, the header says ${node.words[N.LIVE]}`)
    if (node.words[N.LOW]! > low || N.SLOTS + node.count * SLOT_WORDS > node.words[N.LOW]!)
      bad.push("slots and values overlap")
    if (!isRoot && node.count === 0) bad.push("an empty node")
    if (node.level === 0) return
    if (node.kids!.length !== node.count)
      bad.push(`${node.kids!.length} children for ${node.count} slots`)
    for (const [i, kid] of node.kids!.entries()) {
      if (!kid) continue
      if (kid.level !== node.level - 1) bad.push("a child of another level")
      if (node.block !== 0 && kid.block === 0) bad.push("a node on disk has a child that is not")
      if (kid.count > 0 && node.compare(i, kid.fileAt(0), kid.kindAt(0), kid.argAt(0)) !== 0)
        bad.push("a child does not begin with its key")
      visit(kid, false)
    }
  }
  visit(tree.top, true)
  if (nodes !== tree.loaded) bad.push(`${nodes} nodes in memory, ${tree.loaded} counted`)
  if (dirty !== tree.dirty) bad.push(`${dirty} nodes without a home, ${tree.dirty} counted`)
  return bad
}

interface SavedTree {
  readonly snapshot: Snapshot
  readonly items: Item[]
  readonly dead: number[]
  readonly nodes: number
}
/** What was written is all there, and nothing that it needs was given back. */
function reopened(
  blocks: Blocks,
  tree: Tree,
  saved: SavedTree,
): { readonly again: Tree; readonly live: ReadonlySet<number> } {
  for (const block of saved.dead) blocks.held.delete(block)
  const { root } = saved.snapshot
  const again = new Tree(
    blocks.read,
    Tree.root(blocks.read, root.block, root.sum, root.level),
    saved.nodes,
  )
  expect(itemsOf(again)).toEqual(saved.items)
  const live = new Set<number>()
  again.each((node) => live.add(node.block))
  expect(live.size).toBe(again.nodes)
  // Blocks that no root names any more are given back with the next snapshot, and no block is forgotten.
  const waiting = new Set(tree.dead)
  for (const block of blocks.held.keys())
    if (!live.has(block) && !waiting.has(block)) throw new Error(`block ${block} is lost`)
  return { again, live }
}

/** Few files with many items, or many with few, as names and as places of pages are. */
const SHAPES = [
  { files: 3, args: 4000, longest: 12 },
  { files: 2000, args: 4, longest: 40 },
  { files: 200, args: 60, longest: VALUE_WORDS },
] as const
for (let seed = 1; seed <= 12; seed++) {
  test(`seed ${seed}, a tree is what a sorted list is, on disk too`, () => {
    const r = random(seed)
    const shape = SHAPES[seed % SHAPES.length]!
    const blocks = new Blocks()
    let tree = new Tree(blocks.read, TreeNode.empty(0), 1)
    const model = new Map<string, Item>()
    let saved: SavedTree | undefined
    let writing: Generator<TreeNode> | undefined
    let inOrder = 0
    /** Goes on with what a mount finds. */
    const goBack = (again: Tree, live: ReadonlySet<number>, items: readonly Item[]): void => {
      tree = again
      // What a mount finds in no map is free.
      for (const block of blocks.held.keys()) if (!live.has(block)) blocks.held.delete(block)
      model.clear()
      for (const item of items) model.set(item.slice(0, 3).join(), item)
    }
    const change = (): void => {
      const isAdding = r(100) < (model.size > 12_000 ? 20 : 62)
      const key: [number, number, number] =
        r(3) === 0 ? [1 + shape.files, 1, inOrder++] : [1 + r(shape.files), r(3), r(shape.args)]
      if (isAdding) {
        const value = Array.from({ length: r(4) === 0 ? r(shape.longest + 1) : r(6) }, () =>
          r(1 << 30),
        )
        tree.put(...key, value.length)
        tree.words.set(value, tree.at)
        model.set(key.join(), [...key, value])
        return
      }
      const [some] = r(2) === 0 ? [key.join()] : model.keys()
      const [file, kind, arg] = (some ?? key.join()).split(",").map(Number) as [
        number,
        number,
        number,
      ]
      expect(tree.remove(file, kind, arg)).toBe(model.delete(`${file},${kind},${arg}`))
    }
    for (let round = 0; round < 60; round++) {
      for (let i = r(900); i > 0; i--) {
        change()
        // A few nodes of the last snapshot at a time, while the tree changes.
        if (!writing || r(3) > 0) continue
        const next = writing.next()
        if (!next.done) blocks.write(next.value, tree)
        else writing = undefined
      }
      const items = Array.from(model.values()).toSorted(order)
      if (round % 6 === 0) {
        expect(itemsOf(tree)).toEqual(items)
        expect(broken(tree)).toEqual([])
      }
      if (writing) continue
      if (saved) {
        const { again, live } = reopened(blocks, tree, saved)
        if (r(3) === 0) goBack(again, live, saved.items)
      }
      tree.trim(r(3) === 0 ? 0 : 40)
      const dead = tree.takeDead()
      saved = {
        snapshot: tree.snapshot(),
        items: Array.from(model.values()).toSorted(order),
        dead,
        nodes: tree.nodes,
      }
      writing = tree.unwritten(saved.snapshot.root)
    }
    expect(blocks.reads).toBeGreaterThan(0)
  })
}

test("names that come in order fill their nodes", () => {
  const blocks = new Blocks()
  const tree = new Tree(blocks.read, TreeNode.empty(0), 1)
  for (let i = 0; i < 40_000; i++) {
    tree.put(5, 1, i, 6)
    tree.words.fill(i, tree.at, tree.at + 6)
  }
  let used = 0
  let leaves = 0
  tree.each((node) => {
    if (node.level > 0) return
    leaves++
    used += node.used
  })
  expect(used / leaves / NODE_WORDS).toBeGreaterThan(0.95)
})

/** Files of many lengths, so that some node begins and ends with an inode, and all nodes are written. */
function writtenFiles() {
  const [FILES, INODE_WORDS, STRETCH] = [2000, 16, 64]
  const pagesOf = (file: number): number => 1 + (file % 50)
  const blocks = new Blocks()
  const tree = new Tree(blocks.read, TreeNode.empty(0), 1)
  for (let file = 1; file <= FILES; file++) {
    tree.put(file, Kind.INODE, 0, INODE_WORDS)
    tree.words.fill(file, tree.at, tree.at + INODE_WORDS)
    // All of its pages are in a row: the first block, negated, and their checksums.
    tree.put(file, Kind.BLOCKS, 0, 1 + pagesOf(file))
    tree.words.fill(-file * STRETCH, tree.at, tree.at + 1 + pagesOf(file))
  }
  return { tree, blocks, pagesOf }
}
/** Write what has changed. */
function write(tree: Tree, blocks: Blocks): { root: TreeNode; leaves: TreeNode[] } {
  const { root } = tree.snapshot()
  for (const node of tree.unwritten(root)) blocks.write(node, tree)
  const leaves: TreeNode[] = []
  tree.each((node) => void (node.level === 0 && leaves.push(node)))
  return { root, leaves }
}
/** The same tree, read anew from a disk that no longer has this node. */
function without({ block: lost }: TreeNode, root: TreeNode, tree: Tree, blocks: Blocks): Tree {
  const read = (block: number, sum: number): Int32Array => {
    if (block === lost) throw new Damaged(`block ${block}`)
    return blocks.read(block, sum)
  }
  return new Tree(read, Tree.root(read, root.block, root.sum, root.level), tree.nodes)
}
/** Take these files out. Returns how many blocks that frees. */
function drop(tree: Tree, from: number, to: number): number {
  let freed = 0
  const changes = { placed: () => {}, freed: () => void freed++ }
  for (let file = from; file <= to; file++)
    new Index(tree).apply(Int32Array.of(Record.DROP, file), changes)
  return freed
}

test.each([
  ["before", -1, Kind.INODE],
  ["behind", 1, Kind.BLOCKS],
] as const)(
  "all files of a node go when the disk no longer has the node %s it",
  (_, beside, lastKind) => {
    const { tree, blocks, pagesOf } = writtenFiles()
    const { root, leaves } = write(tree, blocks)
    let tried = 0
    for (const [i, leaf] of leaves.entries()) {
      const last = leaf.count - 1
      const lost = leaves[i + beside]
      // Before the files of the first one is the list of those without a name.
      if (i < 2 || !lost || leaf.kindAt(0) !== Kind.INODE || leaf.kindAt(last) !== lastKind)
        continue
      const [from, to] = [leaf.fileAt(0), leaf.fileAt(last)]
      let pages = 0
      for (let file = from; file <= to; file++) pages += pagesOf(file)
      expect(drop(without(lost, root, tree, blocks), from, to)).toBe(pages)
      tried++
    }
    expect(tried).toBeGreaterThan(0)
  },
)

test("a file that had something in the next node goes when the disk no longer has that one", () => {
  const { tree, blocks } = writtenFiles()
  const { leaves } = write(tree, blocks)
  const shared = leaves
    .filter((leaf) => leaf.kindAt(0) === Kind.BLOCKS)
    .map((leaf) => leaf.fileAt(0))
  expect(shared.length).toBeGreaterThan(0)
  for (const file of shared) expect(tree.remove(file, Kind.BLOCKS, 0)).toBe(true)
  const { root, leaves: now } = write(tree, blocks)
  for (const file of shared) {
    const next = now.find((leaf) => leaf.fileAt(0) > file)!
    const again = without(next, root, tree, blocks)
    expect(drop(again, file, file)).toBe(0)
    expect(again.find(file, Kind.INODE, 0)).toBe(false)
  }
})

test("a node that the disk does not have counts with all nodes below it, and none stays in memory", () => {
  const blocks = new Blocks()
  const tree = new Tree(blocks.read, TreeNode.empty(0), 1)
  for (let i = 0; i < 40_000; i++) {
    tree.put(5, Kind.NAME, i, 6)
    tree.words.fill(i, tree.at, tree.at + 6)
  }
  const { root, leaves } = write(tree, blocks)
  expect(root.level).toBe(2)
  const [inner] = root.kids!
  for (const [node, count] of [
    [inner!, 1 + inner!.count],
    [leaves[0]!, 1],
  ] as const) {
    const again = without(node, root, tree, blocks)
    expect([again.missing(), again.loaded]).toEqual([
      { count, damaged: [node.block], unread: new Map() },
      1,
    ])
  }
  expect(tree.missing()).toEqual({ count: 0, damaged: [], unread: new Map() })
})

test("only nodes that nobody is sure of are read, with those below them", () => {
  const blocks = new Blocks()
  const tree = new Tree(blocks.read, TreeNode.empty(0), 1)
  for (let i = 0; i < 40_000; i++) {
    tree.put(5, Kind.NAME, i, 6)
    tree.words.fill(i, tree.at, tree.at + 6)
  }
  const { root, leaves } = write(tree, blocks)
  const [inner] = root.kids!
  const again = without(leaves[0]!, root, tree, blocks)
  const isWholeBeside = (...unsure: readonly TreeNode[]): boolean =>
    again.isWhole((block) => !unsure.some((node) => node.block === block))
  expect(isWholeBeside()).toBe(true)
  expect(isWholeBeside(leaves[1]!, leaves.at(-1)!)).toBe(true)
  // The one above it counts as the same, so nobody looks below that.
  expect(isWholeBeside(leaves[0]!)).toBe(true)
  expect(isWholeBeside(inner!)).toBe(true)
  expect(isWholeBeside(inner!, leaves[0]!)).toBe(false)
  expect(again.isWhole(() => false)).toBe(false)
  expect(again.loaded).toBe(1)
  // A change needs the one above it.
  expect(again.remove(5, Kind.NAME, 400)).toBe(true)
  expect(isWholeBeside(leaves[0]!)).toBe(false)
})
