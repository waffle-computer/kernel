import {
  fileAt,
  FileType,
  HandleField,
  Head,
  InodeField,
  ModeFlag,
  type StoreStat as Stat,
  Time,
  TYPE_SHIFT,
} from "../../kernel/core.ts"
import type { Tables } from "./calls.ts"

const WORD_BYTES = 4

/** What only the tables say of a file, because no program needs it. Both cores keep these rows alike. */
export class FileRows {
  private readonly words: Int32Array
  private readonly view: DataView
  constructor(private readonly tables: Tables) {
    const { memory, at } = tables
    this.words = new Int32Array(memory, at.base * WORD_BYTES)
    this.view = new DataView(memory, at.base * WORD_BYTES)
  }

  private wordOf(row: number, field: InodeField): number {
    return this.tables.at.inode + row * InodeField.WORDS + field
  }
  private get(row: number, field: InodeField): number {
    return this.words[this.wordOf(row, field)]!
  }
  private openedBy(handle: number): number {
    return this.words[this.tables.at.handle + handle * HandleField.WORDS + HandleField.INODE]!
  }
  /** How long an open file is. */
  sizeOf(handle: number): number {
    const size = this.wordOf(this.openedBy(handle), InodeField.SIZE)
    return this.view.getFloat64(size * WORD_BYTES, true)
  }
  /** Whether an open file goes with the last one who has it: it has no name any more, or none in memory. */
  isLeaving(handle: number): boolean {
    const row = this.openedBy(handle)
    if (this.get(row, InodeField.NLINK) === 0) return true
    const isDirectory = this.get(row, InodeField.MODE) >>> TYPE_SHIFT === FileType.DIR
    return !isDirectory && this.get(row, InodeField.NAMED) === 0
  }
  /** A bit when the file is one of the system image, else 0. */
  imageBitOf(row: number): number {
    return this.get(row, InodeField.MODE) & ModeFlag.OF_IMAGE
  }

  /** Add to what a program learns about a file where the tables have it, and when its contents changed. */
  complete(found: Stat): void {
    const row = this.rowOf(found)
    const isFile = found.type === FileType.FILE
    if (isFile && this.get(row, InodeField.AUX) !== 0)
      throw new Error("a file has its contents elsewhere, and no call on this core makes one")
    found.row = row
    found.aux = 0
    const hasContents = found.type !== FileType.DIR
    for (const word of [0, 1])
      found.times[Time.CONTENTS + word] = hasContents
        ? this.words[this.wordOf(row, InodeField.CONTENTS) + word]!
        : 0
  }
  private rowOf({ ino, volume }: Stat): number {
    const { at } = this.tables
    const end = this.words[Head.INODE_HIGH]!
    for (let row = 0; row < end; row++) {
      if (this.get(row, InodeField.MODE) >>> TYPE_SHIFT === 0) continue
      if (this.get(row, InodeField.VOLUME) !== volume) continue
      if (fileAt(this.words, at, row) === ino) return row
    }
    throw new Error(`no row has the file ${ino} that a call has just found`)
  }
}
