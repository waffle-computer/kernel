import { HandleField, InodeField, ModeFlag } from "../../kernel/core.ts"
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
  /** A bit when the file is one of the system image, else 0. */
  imageBitOf(row: number): number {
    return this.get(row, InodeField.MODE) & ModeFlag.OF_IMAGE
  }
}
