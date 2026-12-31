import {
  MAX_MEMORY_OBJECTS,
  MEMORY_OBJECT_BASE,
  MemoryObject,
  MemoryObjectKind,
  MemoryPart,
} from "../../tables/regions.ts"
import { G } from "../../tables/layout.ts"
import { type KernelLayout } from "../../tables/memory.ts"
import { FIRST_VOLUME, Head, InodeField } from "../../tables/store.ts"
import { PartState } from "../calls.ts"

const NO_MAPS = 0
const NO_WAITERS = 0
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
    const file = Atomics.load(words, rowOf(part) + MemoryPart.OfFile)
    if (file === 0) return false
    const inode = words[rowOf(file) + MemoryObject.File]!
    return words[at.base + at.inode + inode * InodeField.WORDS + InodeField.VOLUME] === FIRST_VOLUME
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

/** The same for whoever only has the store's words: the page, before it says that all is saved. */
export function hasUnsavedParts({ w, at }: StoreWords): boolean {
  const base = w.byteOffset / w.BYTES_PER_ELEMENT
  return new PartRows(w.buffer, { base, inode: at.inode }).unsaved().length > 0
}

interface StoreWords {
  readonly w: Int32Array
  readonly at: Pick<KernelLayout, "inode">
}
