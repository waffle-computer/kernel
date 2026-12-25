/** As much of the file tables as the disk Worker's loop and its page look at. */
import { Head } from "../../../kernel/core.ts"
import { END, InodeField } from "../../../kernel/core-ts/files/src/shared/layout.ts"
import { Flag } from "../../../store/disk/head-values.ts"
import { AT } from "./protocol.ts"

const LISTS = [Head.DIRTY_INODES, Head.DIRTY_DENTRIES, Head.DIRTY_PAGES] as const
/** The one file that changes. */
const FILE = 1
const INODE = AT.inode + FILE * InodeField.WORDS

export function format(w: Int32Array): void {
  for (const list of LISTS) w[list] = END
  w[INODE + InodeField.NLINK] = 1
  w[INODE + InodeField.DIRTY] = END
}
/** Something has changed that is not saved yet. */
export function change(w: Int32Array): void {
  Atomics.store(w, Head.DIRTY_INODES, FILE)
  Atomics.add(w, Head.CHANGES, 1)
  Atomics.add(w, Head.DISK_WAKE, 1)
  Atomics.notify(w, Head.DISK_WAKE)
}
/** Answers how many changes there have been. Until `endSave` they are neither changed nor saved. */
export function beginSave(w: Int32Array): number {
  Atomics.store(w, Head.COMMITTING, Flag.UP)
  Atomics.store(w, Head.DIRTY_INODES, END)
  return Atomics.load(w, Head.CHANGES)
}
export const endSave = (w: Int32Array): void => void Atomics.store(w, Head.COMMITTING, Flag.DOWN)
