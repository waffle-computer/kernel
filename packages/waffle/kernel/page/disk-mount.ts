/** Opens a volume for a system that is about to start. */
import { VolumeError } from "../../store/disk/damage.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import { HandleLost } from "../../store/disk/disk-file.ts"
import type { OpenFile } from "../../store/disk/disk-loop.ts"
import type { Emptied } from "../../store/disk/emptied.ts"
import type { MakeHelpers } from "../../store/disk/helpers.ts"
import { volumeId } from "../../store/disk/root.ts"
import { type Needs, readWithRetries, showVolume } from "../../store/disk/volume.ts"
import { readWays, type Wanted } from "../../store/disk/ways.ts"
import { fileAt, Head, InodeField } from "../tables/store.ts"
import type { KernelLayout } from "../tables/memory.ts"
import { USER } from "../tables/layout.ts"
import { OPEN_DIRS, TEMPORARY } from "../late/start-names.ts"
import type { DiskSetup, FoundVolume } from "./disk-messages.ts"
import type { ToldFile } from "./disk-progress.ts"
import { STORE_OWNER } from "./disk-sleep.ts"

/** What a start gives away of a saved volume. */
export const EMPTIED = { name: TEMPORARY.path.slice(1), mode: TEMPORARY.mode, owner: USER }

/**
 * What a start looks for: it follows a link to a folder that is open to all, and none that has a program's name. When a start needs
 * another name, it belongs here.
 */
const wantedBy = (programs: readonly string[]): Wanted[] =>
  OPEN_DIRS.map((path): Wanted => ({ path, follows: true })).concat(
    programs.map((path) => ({ path, follows: false })),
  )
/** The same for whoever chooses between two trees. */
export const needsOf =
  (programs: readonly string[]): Needs =>
  (index) =>
    readWays(index, wantedBy(programs))

/** What opening a volume needs to know of the start. */
interface Start extends Pick<DiskSetup, "memory" | "at" | "programs"> {
  readonly memoryPages?: number | undefined
}
/** What the start does with the volume. */
interface Ways {
  /** The folder that it gives away. */
  readonly emptied?: Emptied
  /** Who works on the tables. */
  readonly make?: MakeHelpers | undefined
}
/**
 * Rejects with a `VolumeError` when the volume is damaged where a start needs it. Damage elsewhere comes up only when somebody looks
 * there, and a system can start without it.
 */
export async function openForStart(
  { memory, at, programs, memoryPages }: Start,
  file: OpenFile,
  { emptied, make }: Ways = {},
): Promise<SharedDisk> {
  const disk = await readWithRetries(
    file,
    (volume) => showVolume(memory, at, STORE_OWNER, volume, memoryPages, make),
    emptied,
    needsOf(programs),
  )
  // Not before the volume is open: another try would put the same names there once more.
  bringNames(disk, at)
  return disk
}
/** The same for a page of its own. When something could not be read, this rejects with the device's own error. */
export function mountVolume(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  file: ToldFile,
  programs: readonly string[],
  memoryPages?: number,
  make?: MakeHelpers,
): Promise<SharedDisk> {
  const start = { memory, at, programs, memoryPages }
  return withOwnError(file, openForStart(start, file, { emptied: EMPTIED, make }))
}
/** Rejects as `mountVolume` does when a start of a page of its own can't open the volume, and changes nothing anywhere. */
export async function insistOnOpening(file: ToldFile, programs: readonly string[]): Promise<void> {
  await withOwnError(
    file,
    readWithRetries(file, () => {}, EMPTIED, needsOf(programs)),
  )
}
async function withOwnError<T>(file: ToldFile, opening: Promise<T>): Promise<T> {
  try {
    return await opening
  } catch (error) {
    throw error instanceof VolumeError && file.unread ? file.unread.error : error
  }
}
/** What the file had, without what the mount has changed. */
export const foundIn = ({ volume }: SharedDisk): FoundVolume => ({
  id: volumeId(volume.root.words),
  latest: volume.latest,
  isNew: volume.isNew,
})
/**
 * Brings the names that a start looks for into memory, so that nobody waits for one folder after the other. The tree was chosen because it
 * has them. Whatever doesn't come now comes when somebody needs it.
 */
function bringNames({ w, loader, volume }: SharedDisk, at: KernelLayout): void {
  try {
    for (const folder of volume.folders) {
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
