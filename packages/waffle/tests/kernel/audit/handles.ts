/** The handles of the file store, including those a Worker holds before it has a descriptor. */
import { Head } from "../../../kernel/tables/store.ts"
import { HandleField as H, MAX_FILES } from "../core/row-layout.ts"
import type { Tables as FileTables } from "./tables.ts"

type Tables = Pick<FileTables, "w" | "at">

interface Handle {
  readonly handle: number
  readonly ino: number
  readonly worker: number | undefined
}

export function handlesOf({ w, at }: Tables): Handle[] {
  const open: Handle[] = []
  for (let handle = 1; handle < w[Head.HANDLE_HIGH]!; handle++) {
    const row = at.handle + handle * H.WORDS
    const ino = w[row + H.INODE]!
    if (ino === 0) continue
    const owner = w[row + H.OWNER]! - 1
    open.push({ handle, ino, worker: owner >= MAX_FILES ? owner - MAX_FILES : undefined })
  }
  return open
}

/** Those that Workers have for themselves, such as the file of a program that they start. */
export const workersHandles = (files: Tables): number[] =>
  handlesOf(files).flatMap(({ handle, worker }) => (worker === undefined ? [] : [handle]))

/** A handle without an open file row names the Worker after all possible rows. */
export function orphansOf(files: Tables, worker: number): number[] {
  return handlesOf(files).flatMap((open) => (open.worker === worker ? [open.handle] : []))
}

export const diskLost = ({ w }: Tables): boolean => Atomics.load(w, Head.DISK_GONE) !== 0
