/**
 * One node of the tree on disk, as it lies there. Leaves hold items, inner nodes hold where their children are, both in
 * the same way: sorted slots from the front, values from the back.
 *
 * header: magic, level, slots, first word in use by values, words that values use, 3 unused
 * slot: file number, kind and length and place of the value, argument. None is ever negative.
 */
export const NODE_BLOCKS = 1
export const NODE_WORDS = NODE_BLOCKS * 1024
const NODE_MAGIC = 0x4544_4f4e
export const N = { MAGIC: 0, LEVEL: 1, COUNT: 2, LOW: 3, LIVE: 4, SLOTS: 8 } as const
export const SLOT_WORDS = 3
const PLACE_BITS = 13
const PLACE = (1 << PLACE_BITS) - 1
const KIND_SHIFT = 2 * PLACE_BITS
/** Longest value. Four of them fit in a node, so that a split always makes room. */
export const VALUE_WORDS = ((NODE_WORDS - N.SLOTS) >> 2) - SLOT_WORDS

/** No slot, and not the one before the first either. */
const NOWHERE = -2

export class TreeNode {
  /** Which snapshot it belongs to. Only nodes of the newest one are changed in place. */
  epoch = 0
  /** Where it is on disk, or 0 when that has not been written yet. */
  block = 0
  sum = 0
  /** The tree has a changed copy instead. */
  isReplaced = false
  /** It has a home, but no flush has returned since it was written there. Only memory surely has it. */
  isOnItsWay = false
  /** For choosing which nodes leave memory. */
  wasUsed = true
  /** Where the last item went in, to notice items that come in order. */
  lastPut = NOWHERE
  constructor(
    readonly words: Int32Array,
    /** Children in memory, for an inner node. */
    readonly kids: (TreeNode | undefined)[] | undefined,
  ) {}

  static empty(level: number): TreeNode {
    const words = new Int32Array(NODE_WORDS)
    words[N.MAGIC] = NODE_MAGIC
    words[N.LEVEL] = level
    words[N.LOW] = NODE_WORDS
    return new TreeNode(words, level > 0 ? [] : undefined)
  }
  /** From disk. Undefined when these words are no node, whatever their checksum says. */
  static of(words: Int32Array): TreeNode | undefined {
    if (words[N.MAGIC] !== NODE_MAGIC) return undefined
    return new TreeNode(
      words,
      words[N.LEVEL]! > 0 ? Array.from<undefined>({ length: words[N.COUNT]! }) : undefined,
    )
  }
  /** A copy that may be changed in the snapshot `epoch`. */
  copyFor(epoch: number): TreeNode {
    const copy = new TreeNode(this.words.slice(), this.kids?.slice())
    copy.lastPut = this.lastPut
    copy.epoch = epoch
    return copy
  }
  joinSnapshot(epoch: number): void {
    this.epoch = epoch
  }
  markReplaced(): void {
    this.isReplaced = true
  }
  /** It was written to `block`, and no flush has returned since. */
  settle(block: number, sum: number): void {
    this.block = block
    this.sum = sum
    this.isOnItsWay = true
  }
  unsettle(): void {
    this.block = 0
    this.sum = 0
    this.isOnItsWay = false
  }
  /** Items that follow slot `i` in order are expected next. */
  putAt(i: number): void {
    this.lastPut = i
  }
  /** Something else than such an item came. */
  loseOrder(): void {
    this.lastPut = NOWHERE
  }

  get level(): number {
    return this.words[N.LEVEL]!
  }
  get count(): number {
    return this.words[N.COUNT]!
  }
  fileAt(i: number): number {
    return this.words[N.SLOTS + i * SLOT_WORDS]!
  }
  kindAt(i: number): number {
    return this.words[N.SLOTS + i * SLOT_WORDS + 1]! >> KIND_SHIFT
  }
  argAt(i: number): number {
    return this.words[N.SLOTS + i * SLOT_WORDS + 2]!
  }
  valueAt(i: number): number {
    return this.words[N.SLOTS + i * SLOT_WORDS + 1]! & PLACE
  }
  lengthAt(i: number): number {
    return (this.words[N.SLOTS + i * SLOT_WORDS + 1]! >> PLACE_BITS) & PLACE
  }
  /** Below 0, 0 or above: slot `i` against a key. */
  compare(i: number, file: number, kind: number, arg: number): number {
    const at = N.SLOTS + i * SLOT_WORDS
    const w = this.words
    return w[at]! - file || (w[at + 1]! >> KIND_SHIFT) - kind || w[at + 2]! - arg
  }

  /** The first slot whose key is not below this one. */
  find(file: number, kind: number, arg: number): number {
    let from = 0
    let to = this.count
    while (from < to) {
      const middle = (from + to) >> 1
      if (this.compare(middle, file, kind, arg) < 0) from = middle + 1
      else to = middle
    }
    return from
  }
  /** Which child has this key, or gets it. That is the first one for a key below all others. */
  childFor(file: number, kind: number, arg: number): number {
    const at = this.find(file, kind, arg)
    if (at < this.count && this.compare(at, file, kind, arg) === 0) return at
    return Math.max(0, at - 1)
  }

  setKey(i: number, file: number, kind: number, arg: number): void {
    const at = N.SLOTS + i * SLOT_WORDS
    this.words[at] = file
    this.words[at + 1] = (kind << KIND_SHIFT) | (this.words[at + 1]! & ((1 << KIND_SHIFT) - 1))
    this.words[at + 2] = arg
  }

  hasRoomFor(length: number): boolean {
    return N.SLOTS + (this.count + 1) * SLOT_WORDS + this.words[N.LIVE]! + length <= NODE_WORDS
  }
  /** Words of slots and values together. */
  get used(): number {
    return this.count * SLOT_WORDS + this.words[N.LIVE]!
  }

  /** Words that the slots from `i` on use, with their values. */
  lengthsFrom(i: number): number {
    let sum = 0
    for (; i < this.count; i++) sum += SLOT_WORDS + this.lengthAt(i)
    return sum
  }

  /** Put a new item at slot `i`. There is room. Its value is for the caller to fill in: returns where. */
  insert(
    i: number,
    file: number,
    kind: number,
    arg: number,
    length: number,
    kid?: TreeNode,
  ): number {
    const w = this.words
    const slots = N.SLOTS + this.count * SLOT_WORDS
    if (slots + SLOT_WORDS + length > w[N.LOW]!) this.pack()
    const at = N.SLOTS + i * SLOT_WORDS
    w.copyWithin(at + SLOT_WORDS, at, slots)
    w[N.LOW]! -= length
    w[N.LIVE]! += length
    w[N.COUNT]!++
    w[at] = file
    w[at + 1] = (kind << KIND_SHIFT) | (length << PLACE_BITS) | w[N.LOW]!
    w[at + 2] = arg
    this.kids?.splice(i, 0, kid)
    return w[N.LOW]!
  }
  delete(i: number): void {
    const w = this.words
    const at = N.SLOTS + i * SLOT_WORDS
    w[N.LIVE]! -= this.lengthAt(i)
    w.copyWithin(at, at + SLOT_WORDS, N.SLOTS + this.count * SLOT_WORDS)
    w[N.COUNT]!--
    this.kids?.splice(i, 1)
  }

  /** Move all values to the back, so that the room between them comes together. */
  private pack(): void {
    const w = this.words
    const old = w.slice()
    let low = NODE_WORDS
    for (let i = 0; i < this.count; i++) {
      const [from, length] = [this.valueAt(i), this.lengthAt(i)]
      low -= length
      w.set(old.subarray(from, from + length), low)
      const at = N.SLOTS + i * SLOT_WORDS + 1
      w[at] = (w[at]! & ~PLACE) | low
    }
    w[N.LOW] = low
  }

  /** Move the slots from `from` on to the end of `to`. */
  moveTo(to: TreeNode, from: number): void {
    for (let i = from; i < this.count; i++) {
      const length = this.lengthAt(i)
      const at = to.insert(
        to.count,
        this.fileAt(i),
        this.kindAt(i),
        this.argAt(i),
        length,
        this.kids?.[i],
      )
      to.words.set(this.words.subarray(this.valueAt(i), this.valueAt(i) + length), at)
    }
    const w = this.words
    for (let i = from; i < this.count; i++) w[N.LIVE]! -= this.lengthAt(i)
    w[N.COUNT] = from
    if (this.kids) this.kids.length = from
  }
}
