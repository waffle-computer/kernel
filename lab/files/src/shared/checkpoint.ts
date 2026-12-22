import { checksum } from "./checksum.ts"
import { PAGE, PAGE_WORDS } from "./layout.ts"
import type { LogPlace, SegmentLog } from "./segment-log.ts"
import type { Space } from "./space.ts"
import { type MapPlace, mapBlocksFor, NextMap, writeMap } from "./space-map.ts"
import type { TreeNode } from "./node.ts"
import type { Tree } from "./tree.ts"

/** Nodes written at once. A program that syncs meanwhile waits for one such write at most. */
const NODES_AT_ONCE = 64

/**
 * Writes the tree as it is now, a few nodes at a time, while commits go on. They change copies and stand in the log
 * after `place`. Nothing on disk leads to what is written here before the root record says so.
 *
 * When the disk takes no more, the next step tries the same again.
 */
export class Checkpoint {
  readonly place: LogPlace
  readonly root: TreeNode
  readonly nodes: number
  /** Blocks of nodes, then of the old map, that nothing needs once the root record names this tree in both places. */
  readonly dead: number[]
  readonly mapBlocks: number[] = []
  nodesWritten = 0
  private readonly map: NextMap
  private readonly unwritten: Generator<TreeNode>
  private areNodesWritten = false
  private readonly staging = new Uint8Array(NODES_AT_ONCE * PAGE)
  private readonly words = new Int32Array(this.staging.buffer)
  /** Nodes in `staging` that already know their block, which the disk has not taken yet. */
  private unsent = { block: 0, count: 0 }
  /** Set once all is written. It still has to be flushed. */
  mapPlace: MapPlace | undefined

  constructor(
    private readonly space: Space,
    private readonly tree: Tree,
    log: SegmentLog,
    oldMap: readonly number[],
    /** Blocks that are still in use, but that nothing after this names: they are about to be free. */
    unnamed: readonly number[],
  ) {
    this.place = log.place
    this.dead = tree.takeDead().concat(oldMap)
    this.map = new NextMap(space, this.dead.concat(unnamed))
    this.root = tree.snapshot().root
    this.nodes = tree.nodes
    this.unwritten = tree.unwritten(this.root)
  }

  /** One short piece of work, unless all is done. Throws `NotWritten`. */
  step(): void {
    this.send()
    if (!this.areNodesWritten) this.writeNodes()
    else if (!this.mapPlace) this.writeMap()
  }

  private send(): void {
    const { block, count } = this.unsent
    if (count > 0) this.space.write(this.staging.subarray(0, count * PAGE), block)
    this.unsent = { block: 0, count: 0 }
  }

  private writeNodes(): void {
    const { block, count } = this.space.take(Math.min(NODES_AT_ONCE, Math.max(1, this.tree.dirty)), 0)
    let i = 0
    for (; i < count; i++) {
      const next = this.unwritten.next()
      if (next.done) break
      this.stage(next.value, block + i, i)
    }
    this.areNodesWritten = i < count
    for (let rest = i; rest < count; rest++) this.space.release(block + rest)
    this.unsent = { block, count: i }
    this.send()
  }

  /** Children come first, and a parent takes their places when it is its turn. */
  private stage(node: TreeNode, block: number, i: number): void {
    this.words.set(node.words, i * PAGE_WORDS)
    this.tree.settled(node, block, checksum(node.words, 0, PAGE_WORDS, block))
    this.map.add(block)
    this.nodesWritten++
  }

  private writeMap(): void {
    // Its own blocks may lie beyond what it covers so far.
    while (this.mapBlocks.length < mapBlocksFor(this.map.segments)) {
      const { block } = this.space.take(1, 0)
      this.mapBlocks.push(block)
      this.map.add(block)
    }
    this.mapPlace = writeMap(this.space.file, this.map.bits, this.mapBlocks)
  }
}
