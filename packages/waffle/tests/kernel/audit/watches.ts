import {
  ALL_CHANGES,
  Bit,
  Change,
  InotifyState,
  MAX_FILE_WATCHES,
} from "../../../kernel/tables/watches.ts"
import { BLOCK_BYTES, WORD_BYTES } from "../../../kernel/tables/layout.ts"
import { COMPUTED, Head, InodeField as N, isStaying } from "../../../kernel/tables/store.ts"
import { Inotify as V, INOTIFY_BASE } from "../../../kernel/tables/rows.ts"
import { ModuleRows } from "../core.ts"
import type { KernelTables } from "./processes.ts"

const {
  FileWatch: W,
  Watching: G,
  WATCHING_BASE,
  WATCH_LISTS,
  WATCH_LIST_BASE,
  MAX_INOTIFY,
} = ModuleRows
const HEARD = ALL_CHANGES | Bit.RECURSIVE
const ROWS_PER_BLOCK = BLOCK_BYTES / WORD_BYTES / W.WORDS

function watchAt({ words, at }: KernelTables, watch: number): number {
  const block = Math.floor((watch - 1) / ROWS_PER_BLOCK)
  const number = words[WATCHING_BASE + G.Blocks + block]! - 1
  return (
    (at.blockBytes + number * BLOCK_BYTES) / WORD_BYTES + ((watch - 1) % ROWS_PER_BLOCK) * W.WORDS
  )
}

/** A closing inotify can still own watches that Rust has already removed from the files' lists. */
function checkOwners(tables: KernelTables, owned: Int32Array, wrong: string[]): number {
  const { words } = tables
  let leaving = 0
  for (let inotify = 0; inotify < MAX_INOTIFY; inotify++) {
    const row = INOTIFY_BASE + inotify * V.WORDS
    let own = 0
    let seen = 0
    let watch = words[row + V.State] === InotifyState.FREE ? 0 : words[row + V.Watches]!
    while (watch && seen < MAX_FILE_WATCHES) {
      const at = watchAt(tables, watch)
      if (words[at + W.Owner] !== inotify + 1) {
        wrong.push(`inotify ${inotify} does not own watch ${watch}`)
        break
      }
      seen++
      if (words[at + W.Inode] === 0) leaving++
      else own++
      watch = words[at + W.Next]!
    }
    if (watch && seen === MAX_FILE_WATCHES) wrong.push(`inotify ${inotify} has a cyclic list`)
    if (own !== owned[inotify])
      wrong.push(`inotify ${inotify} has ${own} watches, ${owned[inotify]} are its`)
  }
  return leaving
}

export function auditWatches(tables: KernelTables): string[] {
  const { words, at } = tables
  const w = words.subarray(at.base)
  const wrong: string[] = []
  const owned = new Int32Array(MAX_INOTIFY)
  let count = 0
  let changes = 0
  for (let list = 0; list < WATCH_LISTS; list++) {
    let watch = words[WATCH_LIST_BASE + list]!
    let seen = 0
    while (watch && seen < MAX_FILE_WATCHES) {
      seen++
      const row = watchAt(tables, watch)
      const ino = words[row + W.Inode]!
      count++
      owned[words[row + W.Owner]! - 1]!++
      changes |= words[row + W.Mask]! | Change.GONE
      if ((ino & (WATCH_LISTS - 1)) !== list)
        wrong.push(`watch ${watch} is in the list of another file`)
      if (w[at.inode + ino * N.WORDS + N.MODE] === 0)
        wrong.push(`watch ${watch} is on a file that has gone`)
      if (ino < COMPUTED && !isStaying(w, at, ino))
        wrong.push(`watch ${watch} is on a file whose row may leave`)
      watch = words[row + W.NextHere]!
    }
    if (watch) wrong.push(`file watch list ${list} is cyclic`)
  }
  if (count === 0 && words[WATCHING_BASE + G.Names] !== 0)
    wrong.push("names of files are kept, and nobody watches")
  const wanted = w[Head.WATCHED]!
  const missing = changes & HEARD & ~wanted
  if (missing !== 0 || (count === 0 && wanted !== 0))
    wrong.push(`changes ${wanted.toString(16)} noted, ${changes.toString(16)} wanted`)
  const leaving = checkOwners(tables, owned, wrong)
  const noted = words[WATCHING_BASE + G.Count]
  if (count + leaving !== noted)
    wrong.push(`${noted} watches on files noted, ${count} there, ${leaving} leaving`)
  return wrong
}
