/** What the kernel's own table says of a program's locks, byte by byte, as the simulator has seen it change. */
import { type LockKind, type LockMode, ModuleRows } from "../../../kernel/core.ts"
import type { Note } from "../../threads.ts"

const { Lock: L, MAX_LOCKS } = ModuleRows
const HIGH = 2 ** 32

/** To whom the kernel counts the locks of a program on one file. */
export interface Owner {
  readonly kind: LockKind
  /** A process number or an open file, as the kind of the lock has it. */
  readonly number: number
  readonly inode: number
}

export class Rows {
  private readonly words = new Int32Array(MAX_LOCKS * L.WORDS)
  /** Word `a` of the table is `b` from now on. */
  add({ a, b }: Note): void {
    this.words[a] = b
  }
  /** The modes of all locks of this owner that lie over the byte. More than one is wrong. */
  over({ kind, number, inode }: Owner, byte: number): readonly LockMode[] {
    return Array.from({ length: MAX_LOCKS }, (_, row) => row * L.WORDS)
      .filter((row) => this.words[row + L.Kind] === (kind as number))
      .filter((row) => this.words[row + L.Owner] === number && this.words[row + L.Inode] === inode)
      .filter((row) => this.wide(row + L.Start) <= byte && byte <= this.wide(row + L.End))
      .map((row) => this.words[row + L.Mode]!)
  }
  private wide(at: number): number {
    return (this.words[at]! >>> 0) + this.words[at + 1]! * HIGH
  }
}
