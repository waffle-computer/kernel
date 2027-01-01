/** What the page can see directly while the core owns the descriptors and changes the files. */
import {
  COMPUTED,
  DentryField,
  fileAt,
  FIRST_VOLUME,
  HandleField,
  InodeField,
  ModeFlag,
  OverflowField,
} from "../tables/store.ts"
import { TYPE_SHIFT } from "../../store/log/records.ts"
import { Errno, FileType, SOURCE_WORDS } from "../tables/files.ts"
import type { KernelLayout } from "../tables/memory.ts"
import type { TableOwner } from "./host/table-owner.ts"

export class PageFileRows {
  readonly memory: SharedArrayBuffer
  readonly w: Int32Array
  readonly at: KernelLayout

  constructor({ memory, words, at }: TableOwner) {
    this.memory = memory
    this.w = words.subarray(at.base)
    this.at = at
  }

  /** A held handle keeps its row until the page closes it. */
  rowOf(handle: number): number {
    const { at, w } = this
    if (handle <= 0 || handle >= at.handles) return -Errno.BADF
    const row = w[at.handle + handle * HandleField.WORDS + HandleField.INODE]!
    return row === 0 ? -Errno.BADF : row
  }

  identityOf(row: number): number {
    const { at, w } = this
    const file = fileAt(w, at, row)
    const volume = w[at.inode + row * InodeField.WORDS + InodeField.VOLUME]
    return volume === FIRST_VOLUME ? file : -file
  }

  isComputed(row: number): boolean {
    if (row >= COMPUTED) return true
    const mode = this.w[this.at.inode + row * InodeField.WORDS + InodeField.MODE]!
    return mode >>> TYPE_SHIFT === FileType.DIR && (mode & ModeFlag.NAMES_COMPUTED) !== 0
  }

  /** Whether programs may have mapped the file, now or before. It needs no lock, so one of them can do so directly after this. */
  mayBeMapped(row: number): boolean {
    if (row >= COMPUTED) return false
    const mode = this.w[this.at.inode + row * InodeField.WORDS + InodeField.MODE]!
    return mode >>> TYPE_SHIFT === FileType.FILE && (mode & ModeFlag.MEMORY_OBJECT) !== 0
  }

  /** The common case needs no lock, source copy or stat. Only a file can have a source. */
  sourceSlot(row: number): number {
    if (row >= COMPUTED) return 0
    const inode = this.at.inode + row * InodeField.WORDS
    if (this.w[inode + InodeField.MODE]! >>> TYPE_SHIFT !== FileType.FILE) return 0
    return this.w[inode + InodeField.AUX]!
  }

  /** Only a hint for keep_waiting, which checks the entire source under the lock before it opens anything. */
  candidate(row: number): Int32Array | undefined {
    const slot = this.sourceSlot(row)
    if (slot <= 0 || slot >= this.at.dentries) return undefined
    const start = this.at.dentry + slot * DentryField.WORDS + OverflowField.NAME
    return this.w.slice(start, start + SOURCE_WORDS)
  }
}
