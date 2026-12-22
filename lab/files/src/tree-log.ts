import { LogWriter } from "./shared/log-file.ts"
import type { Changes, Node, TreeStore } from "./tree-store.ts"

const Record = { NODE: 1, ENTRY: 2, UNENTRY: 3, DROP: 4, DATA: 5 } as const
const NODE_WORDS = 14

/**
 * Option 4 made durable: gather what changed, write final states as one group of an append-only log, flush once.
 * It runs in the Worker that holds the tree, so nothing can change in between and nothing needs freezing.
 */
export class TreeLog implements Changes {
  private readonly nodes = new Set<Node>()
  private readonly ranges = new Map<Node, { start: number; end: number }>()
  private readonly entries = new Map<Node, Map<string, Node | undefined>>()
  private readonly words: Int32Array
  private readonly floats = new Float64Array(5)
  private readonly floatWords = new Int32Array(this.floats.buffer)

  constructor(
    store: TreeStore,
    readonly log: LogWriter,
  ) {
    this.words = new Int32Array(log.chunk.buffer)
    store.changes = this
    store.onSync = () => this.commit()
  }

  node(node: Node): void {
    this.nodes.add(node)
  }
  entry(parent: Node, name: string, node: Node | undefined): void {
    this.nodes.add(parent)
    let names = this.entries.get(parent)
    if (!names) this.entries.set(parent, (names = new Map()))
    names.set(name, node)
  }
  data(node: Node, start: number, end: number): void {
    const range = this.ranges.get(node)
    if (!range) return void this.ranges.set(node, { start, end })
    range.start = Math.min(range.start, start)
    range.end = Math.max(range.end, end)
  }

  commit(): number {
    if (this.nodes.size === 0) return 0
    const w = this.words
    for (const node of this.nodes) {
      const at = this.log.reserve(NODE_WORDS * 4) >> 2
      w[at] = node.nlink === 0 ? Record.DROP : Record.NODE
      w[at + 1] = node.ino
      w[at + 2] = (node.type << 16) | node.mode
      w[at + 3] = node.nlink
      this.floats[0] = node.size
      this.floats[1] = node.atime
      this.floats[2] = node.mtime
      this.floats[3] = node.ctime
      this.floats[4] = node.nextCookie
      for (let i = 0; i < 10; i++) w[at + 4 + i] = this.floatWords[i]!
    }
    for (const [parent, names] of this.entries) for (const [name, node] of names) this.putEntry(parent, name, node)
    for (const [node, range] of this.ranges) if (node.nlink > 0) this.putData(node, range.start, Math.min(range.end, node.size))
    this.nodes.clear()
    this.entries.clear()
    this.ranges.clear()
    this.log.writeLast()
    this.log.flush()
    return 0
  }

  private putEntry(parent: Node, name: string, node: Node | undefined): void {
    const at = this.log.reserve(16 + name.length)
    this.words.set([node ? Record.ENTRY : Record.UNENTRY, parent.ino, node?.ino ?? 0, name.length], at >> 2)
    for (let i = 0; i < name.length; i++) this.log.chunk[at + 16 + i] = name.charCodeAt(i)
  }

  private putData(node: Node, start: number, end: number): void {
    for (let from = start; from < end; from += 1 << 19) {
      const to = Math.min(end, from + (1 << 19))
      const at = this.log.reserve(16 + to - from)
      this.words.set([Record.DATA, node.ino, from, to - from], at >> 2)
      this.log.chunk.set(node.bytes.subarray(from, to), at + 16)
    }
  }
}
