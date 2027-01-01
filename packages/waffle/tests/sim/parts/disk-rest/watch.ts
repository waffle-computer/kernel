import { G } from "../../../../kernel/tables/layout.ts"
import { Head, InodeField } from "../../../../kernel/tables/store.ts"
import { AT } from "../../lock/tables.ts"
import { CallWatch, Called, DISK_WAKE } from "../calls.ts"
import { Saw } from "./plan.ts"

const FILE = AT.base + Head.FILE_STATE
const FILES = AT.base + AT.inode
/** The file whose row has this word, and which one of the row it is. */
function placeOf(address: number): { readonly ino: number; readonly field?: InodeField } {
  const word = address - FILES
  const ino = Math.floor(word / InodeField.WORDS)
  if (ino < 0 || ino >= AT.inodes) return { ino }
  return { ino, field: word % InodeField.WORDS }
}

export class RestWatch extends CallWatch {
  override changed(address: number, old: number, now: number): void {
    super.changed(address, old, now)
    if (address === FILE) this.watching.note(Saw.FILE, now)
    if (address !== DISK_WAKE) return
    this.watching.note(Saw.WAKES)
    // Last, because the next note of whoever calls says that it has woken the one who sleeps.
    this.watching.note(Called.CHANGED, address)
  }
  override stored(address: number, old: number, now: number): void {
    super.stored(address, old, now)
    if (address === G.UpdatesUndone) this.watching.note(Saw.UNDONE)
    const { ino, field } = placeOf(address)
    if (field === InodeField.CTIME) this.watching.note(Saw.TIME_CHANGED, ino)
    if (field === InodeField.NLINK && now === 0) this.watching.note(Saw.NAME_LOST, ino)
  }
  read(address: number, value: number): void {
    const { ino, field } = placeOf(address)
    if (field === InodeField.CTIME) this.watching.note(Saw.TIME_READ, ino)
    if (field === InodeField.NLINK) this.watching.note(Saw.LINKS_READ, ino, value)
  }
}
