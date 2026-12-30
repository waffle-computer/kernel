/** Whether a directory can't go because of a volume, with the core in TypeScript. Rust tells it with its look, see `FactsHave.VOLUMES`. */
import type { Files } from "../../../core.ts"
import { InodeField, MountField, MountState } from "../../../tables/store.ts"
import { mountRow, volumesOf } from "../../../tables/mounts.ts"
import { ROOT_INO } from "../../../tables/files.ts"

/**
 * Whether the directory in this row is the top of a mounted volume, or has one below it. By the rows and not by the paths, because a
 * volume can hide a directory that has the same path as one of its own. For whoever has the lock.
 */
export function hasVolumes({ at, w }: Pick<Files, "at" | "w">, row: number): boolean {
  const parentOf = (directory: number): number =>
    w[at.inode + directory * InodeField.WORDS + InodeField.PARENT]!
  const isIn = (volume: number): boolean => {
    let directory = w[mountRow(volume) + MountField.ROOT]!
    while (directory !== row && directory !== ROOT_INO) directory = parentOf(directory)
    return directory === row
  }
  // The top of one that is ending still says where it was, but no name leads there.
  const isMounted = (volume: number): boolean =>
    w[mountRow(volume) + MountField.STATE] === MountState.MOUNTED
  return volumesOf(w).filter(isMounted).some(isIn)
}
