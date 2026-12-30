import { Damaged } from "./damage.ts"
import { isMissing, Unreadable } from "./disk-file.ts"
import { NODE_WORDS, SLOT_WORDS, TreeNode, VALUE_WORDS } from "./node.ts"

/** Words of a child's value: its block, and the checksum of what was written there. */
const CHILD_WORDS = 2
/** A node with fewer words than this in use looks for a neighbour to join. */
const TOO_EMPTY = NODE_WORDS >> 2
/** Two nodes that need at most this together become one. */
const JOINED = (NODE_WORDS * 3) >> 2

/** Reads the words of a node. Throws `Damaged` or `Unreadable`. */
export type NodeReader = (block: number, sum: number) => Int32Array
/** Gets each item of a scan. False ends it. The words are only good until the tree changes. */
export type Visit = (
  file: number,
  kind: number,
  arg: number,
  words: Int32Array,
  at: number,
  length: number,
) => boolean

/** Whether a key belongs before everything in a node, which may be empty. */
const isBefore = (node: TreeNode, file: number, kind: number, arg: number): boolean =>
  node.count > 0 && node.compare(0, file, kind, arg) > 0

/** A node, or nothing when the disk doesn't give it. Then `onMissing` hears why. */
function ifThere(
  get: () => TreeNode,
  onMissing: (why: Damaged | Unreadable) => void = () => {},
): TreeNode | undefined {
  try {
    return get()
  } catch (error) {
    if (!isMissing(error)) throw error
    onMissing(error)
    return undefined
  }
}

/** The nodes that the disk doesn't give, by their blocks. */
export interface Missing {
  /** With all those below them. */
  readonly count: number
  /** These are gone. */
  readonly damaged: readonly number[]
  /** These may be there the next time, or damaged, and why nobody knows. */
  readonly unread: ReadonlyMap<number, Unreadable>
}

/** The state at one moment, which later changes leave alone. */
export interface Snapshot {
  readonly root: TreeNode
}

/**
 * A B+tree of items, sorted by file number, kind and argument. Only the disk Worker has it. Nodes come from disk when
 * they are needed, and are never written in place: a changed one gets a new home with the next checkpoint. Taking a
 * snapshot costs nothing, because a node that belongs to one is copied before it changes.
 */
export class Tree {
  private epoch = 1
  /** Blocks of nodes that this tree does not have any more, but that a root on disk may still lead to. */
  dead: number[] = []
  /** Nodes in memory, how many of them have no home on disk yet, and nodes in all. */
  loaded = 0
  dirty = 0
  /** Set by `find`, `seek` and `put`: the value of the item. */
  words: Int32Array = new Int32Array(0)
  at = 0
  length = 0
  /** Set by `seek`: the rest of its key. */
  kind = 0
  arg = 0

  constructor(
    private readonly read: NodeReader,
    private root: TreeNode,
    public nodes: number,
  ) {
    this.loaded = 1
    if (root.block === 0) {
      this.dirty = 1
      root.joinSnapshot(this.epoch)
    }
  }

  /** An empty one that is never written, so nothing of it is ever read either. */
  static inMemory(): Tree {
    return new Tree(
      () => {
        throw new Damaged("this tree is only in memory")
      },
      TreeNode.empty(0),
      1,
    )
  }

  /** The top node of a tree on disk. */
  static root(read: NodeReader, block: number, sum: number, level: number): TreeNode {
    const root = TreeNode.of(read(block, sum))
    if (!root || root.level !== level)
      throw new Damaged(`block ${block} is not a node of level ${level}`)
    root.block = block
    root.sum = sum
    return root
  }

  // ---- Looking up ----

  private kid(node: TreeNode, i: number): TreeNode {
    const known = node.kids![i]
    if (known) {
      known.wasUsed = true
      return known
    }
    const kid = this.readKid(node, i)
    node.kids![i] = kid
    this.loaded++
    return kid
  }
  private readKid(node: TreeNode, i: number): TreeNode {
    const at = node.valueAt(i)
    return Tree.root(this.read, node.words[at]!, node.words[at + 1]!, node.level - 1)
  }

  /** True when there is such an item. Then `words`, `at` and `length` say where its value is, until the tree changes. */
  find(file: number, kind: number, arg: number): boolean {
    let node = this.root
    while (node.level > 0) node = this.kid(node, node.childFor(file, kind, arg))
    const i = node.find(file, kind, arg)
    if (i >= node.count || node.compare(i, file, kind, arg) !== 0) return false
    this.found(node.words, node.valueAt(i), node.lengthAt(i))
    return true
  }

  /** Stand at the first item of this file from this key on. False when it has none. */
  seek(file: number, kind: number, arg: number): boolean {
    let isFound = false
    this.scanFile(file, kind, arg, (_, k, a, words, at, length) => {
      this.found(words, at, length)
      this.kind = k
      this.arg = a
      isFound = true
      return false
    })
    return isFound
  }

  /** Every item from this key on, in order, until `visit` has enough. */
  scan(file: number, kind: number, arg: number, visit: Visit): void {
    this.scanIn(this.root, file, kind, arg, visit)
  }
  /**
   * The same for the items of this file. The nodes behind them are not read: the disk may not have those any more, and nothing of
   * this file is there.
   */
  scanFile(file: number, kind: number, arg: number, visit: Visit): void {
    this.scanIn(this.root, file, kind, arg, visit, file)
  }
  private scanIn(
    node: TreeNode,
    file: number,
    kind: number,
    arg: number,
    visit: Visit,
    only?: number,
  ): boolean {
    if (node.level === 0) {
      for (let i = node.find(file, kind, arg); i < node.count; i++) {
        if (only !== undefined && node.fileAt(i) !== only) return false
        const isMore = visit(
          node.fileAt(i),
          node.kindAt(i),
          node.argAt(i),
          node.words,
          node.valueAt(i),
          node.lengthAt(i),
        )
        if (!isMore) return false
      }
      return true
    }
    for (let i = node.childFor(file, kind, arg); i < node.count; i++) {
      if (only !== undefined && node.fileAt(i) > only) return false
      if (!this.scanIn(this.kid(node, i), file, kind, arg, visit, only)) return false
    }
    return true
  }

  // ---- Changing ----

  private added(level: number): TreeNode {
    const node = TreeNode.empty(level)
    node.joinSnapshot(this.epoch)
    this.loaded++
    this.dirty++
    this.nodes++
    return node
  }
  /** A node that may be changed in place. */
  private own(node: TreeNode): TreeNode {
    if (node.epoch === this.epoch) return node
    const copy = node.copyFor(this.epoch)
    if (node.block === 0) node.markReplaced()
    else this.replace(node)
    return copy
  }
  /** A node with a home gets a copy without one. */
  private replace(node: TreeNode): void {
    node.markReplaced()
    this.dead.push(node.block)
    this.dirty++
  }
  private ownKid(node: TreeNode, i: number): TreeNode {
    const kid = this.own(this.kid(node, i))
    node.kids![i] = kid
    return kid
  }

  /**
   * Room for an item's value, whether or not the item is there already. Fill in `length` words of `words` from `at` on
   * before anything else. What it had before is gone.
   */
  put(file: number, kind: number, arg: number, length: number): void {
    if (length > VALUE_WORDS) throw new Error(`a value of ${length} words`)
    this.root = this.own(this.root)
    const right = this.putIn(this.root, file, kind, arg, length)
    if (!right) return
    const root = this.added(this.root.level + 1)
    for (const kid of [this.root, right])
      root.insert(root.count, kid.fileAt(0), kid.kindAt(0), kid.argAt(0), CHILD_WORDS, kid)
    this.root = root
  }

  /** Returns the new node to the right when this one had to be split. */
  private putIn(
    node: TreeNode,
    file: number,
    kind: number,
    arg: number,
    length: number,
  ): TreeNode | undefined {
    if (node.level === 0) return this.putItem(node, file, kind, arg, length)
    const i = node.childFor(file, kind, arg)
    // Below everything there is. No child may have an item below its key, or its two halves would end up the wrong way round.
    if (node.compare(i, file, kind, arg) > 0) node.setKey(i, file, kind, arg)
    const right = this.putIn(this.ownKid(node, i), file, kind, arg, length)
    if (!right) return undefined
    const [f, k, a] = [right.fileAt(0), right.kindAt(0), right.argAt(0)]
    const more = node.hasRoomFor(CHILD_WORDS) ? undefined : this.split(node, i + 1, CHILD_WORDS)
    const target = more && !isBefore(more, f, k, a) ? more : node
    target.insert(target.find(f, k, a), f, k, a, CHILD_WORDS, right)
    return more
  }

  private putItem(
    leaf: TreeNode,
    file: number,
    kind: number,
    arg: number,
    length: number,
  ): TreeNode | undefined {
    const i = leaf.find(file, kind, arg)
    if (i < leaf.count && leaf.compare(i, file, kind, arg) === 0) {
      if (leaf.lengthAt(i) === length) {
        this.found(leaf.words, leaf.valueAt(i), length)
        return undefined
      }
      leaf.delete(i)
    }
    const right = leaf.hasRoomFor(length) ? undefined : this.split(leaf, i, length)
    const target = right && !isBefore(right, file, kind, arg) ? right : leaf
    target.putAt(target.find(file, kind, arg))
    this.found(target.words, target.insert(target.lastPut, file, kind, arg, length), length)
    return right
  }
  private found(words: Int32Array, at: number, length: number): void {
    this.words = words
    this.at = at
    this.length = length
  }

  /**
   * Make a node to the right and move part of this one there, so that an item at slot `i` fits. Items that come in
   * order leave the left node full: files get rising numbers, and names rising cookies.
   */
  private split(node: TreeNode, i: number, length: number): TreeNode {
    const right = this.added(node.level)
    node.moveTo(right, this.splitAt(node, i, length))
    return right
  }
  private splitAt(node: TreeNode, i: number, length: number): number {
    if (i === node.count) return i
    const inOrder = i > 0 && i === node.lastPut + 1
    // What is to the right of `i` moves away, and what comes next goes on filling this node.
    if (inOrder && node.lengthsFrom(i) >= SLOT_WORDS + length) return i
    const half = node.used >> 1
    let at = 0
    for (let sum = 0; sum < half; at++) sum += SLOT_WORDS + node.lengthAt(at)
    return at
  }

  /** False when there was no such item. */
  remove(file: number, kind: number, arg: number): boolean {
    if (!this.find(file, kind, arg)) return false
    this.root = this.own(this.root)
    this.removeIn(this.root, file, kind, arg)
    while (this.root.level > 0 && this.root.count < 2) {
      const only = this.root.count === 1 ? this.kid(this.root, 0) : this.added(0)
      this.forget(this.root)
      this.root = only
    }
    return true
  }
  private removeIn(node: TreeNode, file: number, kind: number, arg: number): void {
    if (node.level === 0) {
      const i = node.find(file, kind, arg)
      node.delete(i)
      node.loseOrder()
      return
    }
    const i = node.childFor(file, kind, arg)
    const kid = this.ownKid(node, i)
    this.removeIn(kid, file, kind, arg)
    // Whoever looks for more of this file can see here that there is none.
    if (kid.count > 0) node.setKey(i, kid.fileAt(0), kid.kindAt(0), kid.argAt(0))
    if (kid.used < TOO_EMPTY) this.join(node, i, kid)
  }

  /** Put a child that has little left together with a neighbour, or take it out when it has nothing. */
  private join(node: TreeNode, i: number, kid: TreeNode): void {
    if (kid.count === 0) {
      node.delete(i)
      this.forget(kid)
      return
    }
    const left = i > 0 ? i - 1 : i
    if (left + 1 >= node.count) return
    const other = this.neighbour(node, left === i ? i + 1 : left)
    if (!other || other.used + kid.used > JOINED) return
    const [a, b] = [this.ownKid(node, left), this.ownKid(node, left + 1)]
    b.moveTo(a, 0)
    a.loseOrder()
    node.delete(left + 1)
    this.forget(b)
  }

  /** Joining only saves room, so nothing fails for a neighbour that the disk does not give. */
  private neighbour(node: TreeNode, i: number): TreeNode | undefined {
    return ifThere(() => this.kid(node, i))
  }

  /**
   * Whether the disk gives every node. Where `isSure` says that a block is still what it was, neither that node nor any below it
   * is read. False says only that one isn't there now, see `missing`. Keeps none in memory.
   */
  isWhole(isSure: (block: number) => boolean): boolean {
    const isWholeFrom = (node: TreeNode): boolean => {
      for (let i = 0; node.level > 0 && i < node.count; i++) {
        const known = node.kids![i]
        const block = known ? known.block : node.words[node.valueAt(i)]!
        if (block !== 0 && isSure(block)) continue
        const kid = known ?? ifThere(() => this.readKid(node, i))
        if (!kid || !isWholeFrom(kid)) return false
      }
      return true
    }
    return isWholeFrom(this.root)
  }

  /** This reads every node that is there, and keeps none in memory. */
  missing(): Missing {
    const damaged: number[] = []
    const unread = new Map<number, Unreadable>()
    const note = (block: number, why: Damaged | Unreadable): void => {
      if (why instanceof Unreadable) unread.set(block, why)
      else damaged.push(block)
    }
    const countIn = (node: TreeNode): number => {
      let count = 1
      for (let i = 0; node.level > 0 && i < node.count; i++) {
        const kid = ifThere(
          () => node.kids![i] ?? this.readKid(node, i),
          (why) => note(node.words[node.valueAt(i)]!, why),
        )
        if (kid) count += countIn(kid)
      }
      return count
    }
    return { count: this.nodes - countIn(this.root), damaged, unread }
  }

  /** This node of the newest snapshot is not needed any more. It has no home on disk. */
  private forget(node: TreeNode): void {
    if (node.epoch !== this.epoch) throw new Error("a node of an older snapshot was taken out")
    this.loaded--
    this.dirty--
    this.nodes--
  }

  // ---- To disk ----

  /** Everything as it is now. Changes from here on go to copies. */
  snapshot(): Snapshot {
    this.epoch++
    return { root: this.root }
  }

  /** Every node of a snapshot that has no home yet, children first. `write` gives each its place and its checksum. */
  *unwritten(node: TreeNode): Generator<TreeNode> {
    if (node.block !== 0) return
    if (node.kids) {
      for (const [i, kid] of node.kids.entries()) {
        if (!kid) continue
        yield* this.unwritten(kid)
        const at = node.valueAt(i)
        node.words[at] = kid.block
        node.words[at + 1] = kid.sum
      }
    }
    yield node
  }
  /** `node` has a home now. If the tree has changed it since, the block is free as soon as the next snapshot is on disk. */
  settled(node: TreeNode, block: number, sum: number): void {
    node.settle(block, sum)
    if (node.isReplaced) this.dead.push(block)
    else this.dirty--
  }
  /** These nodes will not be led to where they were written, and count as if they had never been. */
  unsettle(nodes: readonly TreeNode[]): void {
    const blocks = new Set(nodes.map((node) => node.block))
    this.dead = this.dead.filter((block) => !blocks.has(block))
    for (const node of nodes) {
      node.unsettle()
      if (!node.isReplaced) this.dirty++
    }
  }

  /** Blocks that were in the last snapshot and are not in the one to be taken now. */
  takeDead(): number[] {
    const { dead } = this
    this.dead = []
    return dead
  }

  /** Let nodes leave memory that are on disk and were not used since the last time, when there are more than `most`. */
  trim(most: number): void {
    if (this.loaded <= most) return
    this.trimIn(this.root)
  }
  private trimIn(node: TreeNode): void {
    if (!node.kids) return
    for (const [i, kid] of node.kids.entries()) {
      if (!kid) continue
      this.trimIn(kid)
      const isLeafward = !kid.kids || kid.kids.every((grandkid) => grandkid === undefined)
      if (kid.block !== 0 && !kid.isOnItsWay && !kid.wasUsed && isLeafward)
        this.unload(node, i, kid)
      else kid.wasUsed = false
    }
  }
  private unload(node: TreeNode, i: number, kid: TreeNode): void {
    const at = node.valueAt(i)
    // Its parent may have been copied before it was written, and then does not know yet.
    if (node.words[at] !== kid.block) {
      if (node.block !== 0) throw new Error("a node on disk names another child")
      node.words[at] = kid.block
      node.words[at + 1] = kid.sum
    }
    node.kids![i] = undefined
    this.loaded--
  }

  // ---- For the checks ----

  get top(): TreeNode {
    return this.root
  }

  /** Every node, as far as it is or can be read. */
  each(visit: (node: TreeNode) => void): void {
    const go = (node: TreeNode): void => {
      visit(node)
      if (node.level > 0) for (let i = 0; i < node.count; i++) go(this.kid(node, i))
    }
    go(this.root)
  }
}
