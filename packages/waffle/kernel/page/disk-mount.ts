/** Opens a volume for a system that is about to start. */
import { Damaged, VolumeError } from "../../store/disk/damage.ts"
import type { SharedDisk, Volume } from "../../store/disk/disk.ts"
import { HandleLost } from "../../store/disk/disk-file.ts"
import type { MakeHelpers } from "../../store/disk/helpers.ts"
import type { Index } from "../../store/disk/index.ts"
import { volumeId } from "../../store/disk/root.ts"
import { SavedPaths } from "../../store/disk/saved-paths.ts"
import { readWithRetries, showVolume } from "../../store/disk/volume.ts"
import { fileAt, Head, InodeField, type KernelLayout, USER } from "../core.ts"
import { OPEN_DIRS, TEMPORARY } from "../late/start-names.ts"
import type { FoundVolume } from "./disk-messages.ts"
import type { ToldFile } from "./disk-progress.ts"
import { STORE_OWNER } from "./disk-sleep.ts"

/** What a start gives away of a saved volume. */
export const EMPTIED = { name: TEMPORARY.path.slice(1), mode: TEMPORARY.mode, owner: USER }

/**
 * Answers what `use` makes of the volume, see `readWithRetries`. Rejects with a `VolumeError` when the volume is damaged where a start of
 * this page needs it, and with the device's own error when that could not be read. Damage elsewhere comes up only when somebody looks
 * there, and a system can start without it.
 */
export async function readForStart<T>(file: ToldFile, use: (volume: Volume) => T): Promise<T> {
  try {
    return await readWithRetries(file, use, EMPTIED)
  } catch (error) {
    throw error instanceof VolumeError && file.unread ? file.unread.error : error
  }
}
/** The same, and gets `memory` ready for it. The names that a start looks for are there then. */
export async function mountVolume(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  file: ToldFile,
  programs: readonly string[],
  memoryPages?: number,
  make?: MakeHelpers,
): Promise<SharedDisk> {
  const { disk, folders } = await readForStart(file, (volume) => {
    const folders = neededIn(volume.index, programs)
    return { folders, disk: showVolume(memory, at, STORE_OWNER, volume, memoryPages, make) }
  })
  // Not before the volume is open: another try would put the same names there once more.
  bringNames(disk, at, folders)
  return disk
}
/** What the file had, without what the mount has changed. */
export const foundIn = ({ volume }: SharedDisk): FoundVolume => ({
  id: volumeId(volume.root.words),
  latest: volume.latest,
  isNew: volume.isNew,
})
/**
 * Looks for what a start looks for, in the same way, and for nothing else: it follows a link to a folder that is open to all, and
 * none that has a program's name. Answers the numbers of all folders on the way.
 */
export function neededIn(index: Index, programs: readonly string[]): number[] {
  const paths = new SavedPaths(index)
  const insist = (path: string, followsLast: boolean): void => {
    if (!paths.follow(path, followsLast)) throw new Damaged(`names on the way to ${path}`)
  }
  for (const path of OPEN_DIRS) insist(path, true)
  for (const path of programs) insist(path, false)
  return Array.from(paths.directories.keys())
}
/** Otherwise the first programs would wait for each of them. Whatever doesn't come now comes when somebody needs it. */
function bringNames({ w, loader }: SharedDisk, at: KernelLayout, folders: readonly number[]): void {
  try {
    for (const folder of folders) {
      const row = rowOf(w, at, folder)
      if (row !== undefined) loader.names(row)
    }
  } catch (error) {
    // The browser has ended the file. It is opened again before anything else is done with it.
    if (!(error instanceof HandleLost)) throw error
  }
}
/** The row of a folder whose names aren't there yet. Before anybody works there are only a few rows. */
function rowOf(w: Int32Array, at: KernelLayout, folder: number): number | undefined {
  for (let row = 1; row < w[Head.INODE_HIGH]!; row++) {
    const inode = at.inode + row * InodeField.WORDS
    if (w[inode + InodeField.ABSENT] !== 0 && fileAt(w, at, row) === folder) return row
  }
  return undefined
}
