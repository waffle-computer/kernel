import { checksum } from "../log/checksum.ts"
import { PAGE, PAGE_WORDS } from "../../kernel/tables/store.ts"
import type { LogPlace, SegmentLog } from "./segment-log.ts"
import type { Space } from "./space.ts"
import { type MapPlace, mapBlocksFor, NextMap, writeMap } from "./space-map.ts"
import type { Index } from "./index.ts"
import type { TreeNode } from "./node.ts"
import type { Tree } from "./tree.ts"

/** Nodes written at once. A program that syncs meanwhile waits for one such write at most. */
const NODES_AT_ONCE = 64

/**
 * Writes the tree as it is now, a few nodes at a time, while commits go on. They change copies and stand in the log
 * after `place`. Nothing on disk leads to what is written here before the root record says so.
 *
 * It gets only blocks that were free at `place` and that no commit has touched since. A mount reads the map of this tree
 * first and the log from `place` on after that. If the log freed or used one of these blocks, that would count.
 */
export class Checkpoint {
  readonly place: LogPlace
  readonly root: TreeNode
  readonly nodes: number
  /** What the index knew at `place`. A mount hears of later files and changes from the log. */
  readonly nextFile: number
  readonly latest: Int32Array
  /** Blocks of nodes, then of the old map, that nothing needs once the root record names this tree in both places. */
  readonly dead: number[]
  readonly mapBlocks: number[] = []
  readonly written: TreeNode[] = []
  private readonly map: NextMap
  private readonly unwritten: Generator<TreeNode>
  private readonly tree: Tree
  private areNodesWritten = false
  private readonly staging = new Uint8Array(NODES_AT_ONCE * PAGE)
  private readonly words = new Int32Array(this.staging.buffer)
  /** Set once all is written. It still has to be flushed. */
  mapPlace: MapPlace | undefined

  constructor(
    private readonly space: Space,
    index: Index,
    log: SegmentLog,
    private readonly oldMap: readonly number[],
    /** Blocks that are still in use, but that nothing after this names: they are about to be free. */
    unnamed: readonly number[],
  ) {
    const { tree } = index
    this.tree = tree
    this.nextFile = index.nextFile
    this.latest = index.latest.slice()
    this.place = log.place
    this.dead = tree.takeDead().concat(oldMap)
    this.map = new NextMap(space, this.dead.concat(unnamed))
    space.beginTree()
    this.root = tree.snapshot().root
    this.nodes = tree.nodes
    this.unwritten = tree.unwritten(this.root)
  }

  /** One short piece of work, unless all is done. Throws `NotWritten`, and then the tree has to be dropped. */
  step(): void {
    if (!this.areNodesWritten) this.writeNodes()
    else if (!this.mapPlace) this.writeMap()
  }

  /** A flush has returned after everything was written. */
  landed(): void {
    for (const node of this.written) node.isOnItsWay = false
  }

  /** Go back to before this tree began. Nothing on disk leads to it. */
  drop(): void {
    const { space, tree } = this
    space.endTree()
    for (const block of this.written.map((node) => node.block).concat(this.mapBlocks))
      space.release(block)
    tree.unsettle(this.written)
    tree.dead = this.dead.slice(0, this.dead.length - this.oldMap.length).concat(tree.dead)
  }

  private writeNodes(): void {
    const { block, count } = this.space.takeForTree(
      Math.min(NODES_AT_ONCE, Math.max(1, this.tree.dirty)),
    )
    let i = 0
    for (; i < count; i++) {
      const next = this.unwritten.next()
      if (next.done) break
      this.stage(next.value, block + i, i)
    }
    this.areNodesWritten = i < count
    for (let rest = i; rest < count; rest++) this.space.release(block + rest)
    if (i > 0) this.space.write(this.staging.subarray(0, i * PAGE), block)
  }

  /** Children come first, and a parent takes their places when it is its turn. */
  private stage(node: TreeNode, block: number, i: number): void {
    this.words.set(node.words, i * PAGE_WORDS)
    this.tree.settled(node, block, checksum(node.words, 0, PAGE_WORDS, block))
    this.map.add(block)
    this.written.push(node)
  }

  private writeMap(): void {
    // Its own blocks may lie beyond what it covers so far.
    while (this.mapBlocks.length < mapBlocksFor(this.map.segments)) {
      const { block } = this.space.takeForTree(1)
      this.mapBlocks.push(block)
      this.map.add(block)
    }
    this.mapPlace = writeMap(this.space, this.map.bits, this.mapBlocks)
    this.space.endTree()
  }
}
