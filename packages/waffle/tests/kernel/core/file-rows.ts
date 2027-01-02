/** One file or directory at a time on tables that no other Worker is changing. */
import type { PageLoader } from "../../../store/disk/disk-loads.ts"
import { tableOf } from "../audit/away.ts"
import { copyOverflow, nameReader } from "../audit/names.ts"
import type { Tables } from "../audit/tables.ts"
import {
  Absent,
  DentryField as D,
  fileAt,
  HAS_SOURCE,
  InodeField as I,
  PERMISSIONS,
} from "../../../kernel/tables/store.ts"
import { FileType, type Stat as StoreStat, Time } from "../../../kernel/tables/files.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import { WORD_BYTES } from "../../../kernel/tables/layout.ts"

export class FileRows {
  readonly w: Int32Array
  readonly at: Tables["at"]
  private readonly sizes: Float64Array
  readonly name: (entry: number) => string

  constructor(tables: Tables) {
    const { w, at } = tables
    this.w = w
    this.at = at
    this.sizes = new Float64Array(w.buffer, w.byteOffset, w.length / 2)
    this.name = nameReader(tables)
  }

  /** Keep cookies rather than rows across visits. A later lookup can evict an earlier
   * sibling, and a directory with a table need never fit all at once. */
  *loadedEntries(row: number, path: string, disk?: PageLoader): Iterable<number> {
    const bring = (hash?: number): void => {
      const answer = disk?.names(row, hash)
      if (answer !== 0) throw new Error(`cannot load names of ${path}: ${answer}`)
    }
    if (this.inode(row, I.ABSENT) === Absent.ALL) bring()
    if (this.inode(row, I.ABSENT) === Absent.NONE) {
      yield* this.entries(row)
      return
    }
    const table = tableOf(this, row)
    if (!table) throw new Error(`no table for ${path}`)
    const all = new Map(table.names)
    for (const entry of this.entries(row))
      all.set(this.w[entry + D.COOKIE]!, this.w[entry + D.HASH]!)
    for (const [cookie, hash] of Array.from(all).toSorted(([one], [other]) => one - other)) {
      const here = this.withCookie(row, cookie)
      if (!here) bring(hash)
      const found = here || this.withCookie(row, cookie)
      if (!found) throw new Error(`name ${cookie} of ${path} stays away`)
      yield found
    }
  }
  private withCookie(row: number, cookie: number): number {
    for (const entry of this.entries(row)) if (this.w[entry + D.COOKIE] === cookie) return entry
    return 0
  }

  *entries(directory: number): Iterable<number> {
    let slot = this.inode(directory, I.FIRST)
    for (let left = this.at.dentries; slot > 0; left--) {
      if (!left) throw new Error("cycle in directory entries")
      const entry = this.at.dentry + slot * D.WORDS
      yield entry
      slot = this.w[entry + D.NEXT]!
    }
  }
  entryIn(directory: number, name: string): number {
    for (const entry of this.entries(directory)) if (this.name(entry) === name) return entry
    throw new Error(`no entry for ${name}`)
  }

  linkText(row: number): string {
    const size = this.size(row)
    const words = new Int32Array(Math.ceil(size / WORD_BYTES))
    copyOverflow(this.w, this.at, this.inode(row, I.DIRECT), words)
    return String.fromCharCode(...new Uint8Array(words.buffer, 0, size))
  }

  inode(row: number, field: I): number {
    return this.w[this.at.inode + row * I.WORDS + field]!
  }
  private size(row: number): number {
    return this.sizes[(this.at.inode + row * I.WORDS + I.SIZE) / 2]!
  }
  /** Includes the contents version and the source of an image file, which program stat omits. */
  fill(row: number, into: StoreStat): void {
    const { w, at } = this
    const mode = this.inode(row, I.MODE)
    into.ino = fileAt(w, at, row)
    into.row = row
    into.volume = this.inode(row, I.VOLUME)
    into.mode = mode & PERMISSIONS
    into.type = mode >>> TYPE_SHIFT
    into.uid = this.inode(row, I.UID)
    into.gid = this.inode(row, I.GID)
    into.nlink = this.inode(row, I.NLINK)
    into.size = this.size(row)
    const directory = into.type === FileType.DIR
    const start = at.inode + row * I.WORDS + I.ATIME
    into.times.set(w.subarray(start, start + Time.CONTENTS))
    into.times[Time.CONTENTS] = directory ? 0 : this.inode(row, I.CONTENTS)
    into.times[Time.CONTENTS + 1] = directory ? 0 : this.inode(row, I.CONTENTS + 1)
    into.source.fill(0)
    into.aux = directory ? 0 : this.inode(row, I.AUX)
    if (into.type !== FileType.FILE || !into.aux) return
    copyOverflow(w, at, into.aux, into.source)
    into.aux = HAS_SOURCE
  }
}
