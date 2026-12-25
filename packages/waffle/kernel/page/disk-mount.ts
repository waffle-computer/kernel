/** Opens a volume for a system that is about to start. */
import { Damaged, VolumeError } from "../../store/disk/damage.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import { volumeId } from "../../store/disk/root.ts"
import { openWithRetries } from "../../store/disk/volume.ts"
import { nsAt } from "../../store/time.ts"
import { type KernelLayout, newStat, ROOT_INO, SharedStore, StoreErrno, USER } from "../core.ts"
import { OPEN_DIRS, TEMPORARY } from "../late/start-names.ts"
import type { FoundVolume } from "./disk-messages.ts"
import type { ToldFile } from "./disk-progress.ts"
import { STORE_OWNER } from "./disk-sleep.ts"

/** What a start gives away of a saved volume. */
export const EMPTIED = { name: TEMPORARY.path.slice(1), mode: TEMPORARY.mode, owner: USER }

/**
 * Rejects with a `VolumeError` when the volume is damaged where a start of this page needs it, and with the device's own error when that
 * could not be read. Damage elsewhere comes up only when somebody looks there, and a system can start without it.
 */
export async function mountVolume(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  file: ToldFile,
  programs: readonly string[],
  places = 0,
): Promise<SharedDisk> {
  const check = (disk: SharedDisk): void => lookAtNames(memory, at, disk, programs)
  try {
    return await openWithRetries(memory, at, STORE_OWNER, file, places, check, EMPTIED)
  } catch (error) {
    throw error instanceof VolumeError && file.unread ? file.unread.error : error
  }
}
/** Right after the mount, before anything is changed. */
export const foundIn = ({ volume, index }: SharedDisk): FoundVolume => ({
  id: volumeId(volume.root.words),
  latest: nsAt(index.latest, 0),
  isNew: volume.isNew,
})
/**
 * Looks for what a start looks for, in the same way, and for nothing else: it follows a link to a folder that is open to all, and
 * none that has a program's name. One name brings all others of its folder.
 */
function lookAtNames(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  disk: SharedDisk,
  programs: readonly string[],
): void {
  const files = new SharedStore(memory, at, STORE_OWNER)
  files.loader = disk.loader
  const found = newStat()
  const insist = (path: string, follows: boolean): void => {
    if (files.stat(ROOT_INO, path, follows, found) === -StoreErrno.IO)
      throw new Damaged(`names on the way to ${path}`)
  }
  for (const path of OPEN_DIRS) insist(path, true)
  for (const path of programs) insist(path, false)
}
