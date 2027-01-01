import {
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
  PartState,
} from "./regions.ts"
import { G } from "./layout.ts"
import { type KernelLayout } from "./memory.ts"
import { FIRST_VOLUME, Head, InodeField } from "./store.ts"

const NO_MAPS = 0
const NO_WAITERS = 0
const NO_NAMES = 0
const NO_INODE = 0
/** The base of a store that has its memory for itself. */
const NO_KERNEL = 0
const IS_THERE = 0
const INT64_WORDS = BigInt64Array.BYTES_PER_ELEMENT / Int32Array.BYTES_PER_ELEMENT

const rowOf = (part: number): number => MEMORY_OBJECT_BASE + (part - 1) * MemoryPart.WORDS
const isPart = (words: Int32Array, row: number): boolean =>
  Atomics.load(words, row + MemoryPart.Kind) === MemoryObjectKind.Part

/**
 * Which parts are worth a call. It reads the table without the lock, so each answer is only a hint: Rust decides again under it. A row
 * that changes meanwhile is found by the next look, because whoever changes it asks for one.
 */
export class PartRows {
  readonly words: Int32Array
  private readonly longs: BigUint64Array

  constructor(
    memory: ArrayBufferLike,
    private readonly at: Pick<KernelLayout, "base" | "inode">,
  ) {
    this.words = new Int32Array(memory)
    this.longs = new BigUint64Array(memory)
  }

  private *all(): Generator<{ readonly part: number; readonly row: number }> {
    for (let part = 1; part <= MAX_MEMORY_OBJECTS; part++) {
      const row = rowOf(part)
      if (isPart(this.words, row)) yield { part, row }
    }
  }

  get hasAny(): boolean {
    return !this.all().next().done
  }

  unmapped(): number[] {
    return Array.from(this.all())
      .filter(({ row }) => Atomics.load(this.words, row + MemoryPart.Maps) === NO_MAPS)
      .map(({ part }) => part)
  }

  /** Parts of files in the first volume, with bytes that the files' pages lack. */
  unsaved(): number[] {
    return Array.from(this.all())
      .filter(({ part, row }) => this.isDirty(row) && this.isInFirstVolume(part))
      .map(({ part }) => part)
  }

  /** This Worker still has one of those for itself. */
  holdsUnsaved(worker: number): boolean {
    return this.unsaved().some(
      (part) => Atomics.load(this.words, rowOf(part) + MemoryPart.Busy) === worker + 1,
    )
  }

  /** Another number whenever a part gets something new to save. */
  get brings(): number {
    return Array.from(this.all()).reduce(
      (sum, { row }) => sum + Number(this.long(row, MemoryPart.Brings)),
      0,
    )
  }

  /** Some program maps it, or a thread sleeps on a futex in its file. */
  isInUse(part: number): boolean {
    const row = rowOf(part)
    if (Atomics.load(this.words, row + MemoryPart.Maps) !== NO_MAPS) return true
    const file = Atomics.load(this.words, row + MemoryPart.OfFile)
    return file !== 0 && Atomics.load(this.words, rowOf(file) + MemoryObject.Waiters) !== NO_WAITERS
  }

  isLeaving(part: number): boolean {
    const row = rowOf(part)
    return isPart(this.words, row) && this.stateOf(row) === PartState.Leaving
  }

  /** Only a file there can have a disk. */
  isInFirstVolume(part: number): boolean {
    const { words, at } = this
    const inode = this.inodeOf(part)
    if (inode === NO_INODE) return false
    return words[at.base + at.inode + inode * InodeField.WORDS + InodeField.VOLUME] === FIRST_VOLUME
  }
  /** Of the file that it is a part of. `NO_INODE` when the row has been given back, also when it is a file's own by now. */
  inodeOf(part: number): number {
    const row = rowOf(part)
    if (!isPart(this.words, row)) return NO_INODE
    const file = Atomics.load(this.words, row + MemoryPart.OfFile)
    return file === 0 ? NO_INODE : this.words[rowOf(file) + MemoryObject.File]!
  }

  /** Whether a part of that file has this number now. One that has gone has none, and its number can be another file's by then. */
  isOf(part: number, inode: number): boolean {
    return inode !== NO_INODE && this.inodeOf(part) === inode
  }

  private long(row: number, field: MemoryPart): bigint {
    return Atomics.load(this.longs, (row + field) / INT64_WORDS)
  }
  private stateOf(row: number): PartState {
    return Atomics.load(this.words, row + MemoryPart.State)
  }

  private isDirty(row: number): boolean {
    const [brings, saved] = [MemoryPart.Brings, MemoryPart.Saved].map((field) =>
      this.long(row, field),
    )
    return this.stateOf(row) === PartState.Full && brings !== saved
  }

  // The words around the table that say when somebody has to look.

  get isDiskGone(): boolean {
    return Atomics.load(this.words, this.at.base + Head.DISK_GONE) !== IS_THERE
  }
  wakeDisk(): void {
    this.wake(this.at.base + Head.DISK_WAKE)
  }
  wakePage(): void {
    this.wake(G.OverWake)
  }
  private wake(at: number): void {
    Atomics.add(this.words, at, 1)
    Atomics.notify(this.words, at)
  }
}

/**
 * The files with a name whose mapped bytes aren't all in their pages, for whoever only has the store's words. A file can be there more
 * than once, for each of its parts.
 */
export function filesWithUnsavedParts({ w, at }: StoreWords): number[] {
  // Without a kernel in front of it there are no buffers, and these words are the store's own.
  if (at.base === NO_KERNEL) return []
  const rows = new PartRows(w.buffer, at)
  const files = rows.unsaved().map((part) => rows.inodeOf(part))
  return files.filter((ino) => w[at.inode + ino * InodeField.WORDS + InodeField.NLINK] !== NO_NAMES)
}

interface StoreWords {
  readonly w: Int32Array
  readonly at: Pick<KernelLayout, "base" | "inode">
}
