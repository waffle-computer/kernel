import { fileAt, FIRST_VOLUME, Head, InodeField, ModeFlag } from "../../../kernel/tables/store.ts"
import { HandleField } from "../../kernel/core.ts"
import { type Stat, Time } from "../../../kernel/tables/files.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import type { Tables } from "./calls.ts"

const WORD_BYTES = 4

/** What only the tables say of a file, because no program needs it. */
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
  /** The number of an open file and its times, as a call that finds it by its name says them. */
  statOf(handle: number): Pick<Stat, "ino" | "times"> {
    return this.timesIn(this.openedBy(handle))
  }
  /** The same of a file with this number in the volume of all programs, when it is in memory. */
  statOfFile(ino: number): Pick<Stat, "ino" | "times"> | undefined {
    const row = this.findRow(ino, FIRST_VOLUME)
    return row === undefined ? undefined : this.timesIn(row)
  }
  private timesIn(row: number): Pick<Stat, "ino" | "times"> {
    const at = this.wordOf(row, InodeField.ATIME)
    const times = new Int32Array(Time.WORDS)
    times.set(this.words.subarray(at, at + Time.CONTENTS))
    times.set(this.contentsAt(row), Time.CONTENTS)
    return { ino: fileAt(this.words, this.tables.at, row), times }
  }
  /** A bit when the file is one of the system image, else 0. */
  imageBitOf(row: number): number {
    return this.get(row, InodeField.MODE) & ModeFlag.OF_IMAGE
  }
  /** The row of a file that a call has just found. */
  rowOf({ ino, volume }: Stat): number {
    const row = this.findRow(ino, volume)
    if (row !== undefined) return row
    throw new Error(`no row has the file ${ino} that a call has just found`)
  }
  private findRow(ino: number, volume: number): number | undefined {
    const { at } = this.tables
    const end = this.words[Head.INODE_HIGH]!
    for (let row = 0; row < end; row++) {
      if (this.get(row, InodeField.MODE) >>> TYPE_SHIFT === 0) continue
      if (this.get(row, InodeField.VOLUME) !== volume) continue
      if (fileAt(this.words, at, row) === ino) return row
    }
    return undefined
  }
  /** Whether something stands for the contents of a file, which are elsewhere. */
  isElsewhere(row: number): boolean {
    return this.get(row, InodeField.AUX) !== 0
  }
  /** When its contents changed, as the two words of a time. */
  contentsAt(row: number): readonly [number, number] {
    const at = this.wordOf(row, InodeField.CONTENTS)
    return [this.words[at]!, this.words[at + 1]!]
  }
}
