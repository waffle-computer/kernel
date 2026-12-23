import { checksum, PAGE } from "../../kernel/core.ts"
import { Damaged } from "./damage.ts"
import { type DiskFile, HandleLost } from "./disk-file.ts"
import { NODE_WORDS } from "./node.ts"
import type { NodeReader } from "./tree.ts"

const WINDOW_NODES = 16
const WINDOWS = 8
const NONE = -1

/**
 * Nodes that were saved together lie together, and whoever opens a large volume or walks through its directories needs
 * most of them. So the second node from the same 64 KiB brings all of them.
 *
 * What is here can be old: nobody says when a block gets something else. The caller compares the checksum and reads the
 * node by itself when it does not fit.
 */
class NodeWindows {
  private words: Int32Array | undefined
  private readonly held = new Int32Array(WINDOWS).fill(NONE)
  private oldest = 0
  /** Windows from which one node was read not long ago. */
  private readonly touched = new Int32Array(WINDOWS).fill(NONE)
  private oldestTouched = 0
  constructor(private readonly file: DiskFile) {}

  find(block: number): Int32Array | undefined {
    const window = Math.floor(block / WINDOW_NODES)
    let place = this.held.indexOf(window)
    if (place < 0) {
      if (!this.isSecond(window)) return undefined
      place = this.bring(window)
    }
    if (place < 0) return undefined
    const from = (place * WINDOW_NODES + (block % WINDOW_NODES)) * NODE_WORDS
    return this.words!.slice(from, from + NODE_WORDS)
  }
  private isSecond(window: number): boolean {
    if (this.touched.includes(window)) return true
    this.touched[this.oldestTouched] = window
    this.oldestTouched = (this.oldestTouched + 1) % WINDOWS
    return false
  }
  /** Its place, or -1 when it cannot be read as a whole. */
  private bring(window: number): number {
    const place = this.oldest
    this.words ??= new Int32Array(WINDOWS * WINDOW_NODES * NODE_WORDS)
    this.held[place] = NONE
    const bytes = new Uint8Array(
      this.words.buffer,
      place * WINDOW_NODES * PAGE,
      WINDOW_NODES * PAGE,
    )
    try {
      this.file.read(bytes, { at: window * WINDOW_NODES * PAGE })
    } catch (error) {
      if (error instanceof HandleLost) throw error
      return NONE
    }
    this.held[place] = window
    this.oldest = (place + 1) % WINDOWS
    return place
  }
}

/** Reads nodes of the tree, and throws `Damaged` for one that is not what its parent says. */
export function nodeReader(file: DiskFile): NodeReader {
  const windows = new NodeWindows(file)
  const fits = (words: Int32Array, block: number, sum: number): boolean =>
    checksum(words, 0, NODE_WORDS, block) === sum
  return (block, sum) => {
    const near = windows.find(block)
    if (near && fits(near, block, sum)) return near
    const words = new Int32Array(NODE_WORDS)
    try {
      file.read(new Uint8Array(words.buffer), { at: block * PAGE })
    } catch (error) {
      throw error instanceof HandleLost
        ? error
        : new Damaged(`names and metadata in block ${block} cannot be read: ${String(error)}`)
    }
    if (!fits(words, block, sum)) throw new Damaged(`names and metadata in block ${block}`)
    return words
  }
}
