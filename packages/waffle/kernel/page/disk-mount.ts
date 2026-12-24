/** Opens a volume for a system that is about to start. */
import { Damaged, VolumeError } from "../../store/disk/damage.ts"
import type { SharedDisk } from "../../store/disk/disk.ts"
import { openWithRetries } from "../../store/disk/volume.ts"
import { type KernelLayout, newStat, ROOT_INO, SharedStore, StoreErrno } from "../core.ts"
import type { ToldFile } from "./disk-progress.ts"
import { STORE_OWNER } from "./disk-sleep.ts"

/**
 * No start gets by without the names on the way to these: it puts its programs, its folders and its own files there. None has to
 * be there itself.
 */
const NEEDED = [
  "/bin/sh",
  "/usr/bin/sh",
  "/tmp",
  "/home/user",
  "/work",
  "/etc/machine-id",
  "/usr/share/zoneinfo/UTC",
]

/**
 * Rejects with a `VolumeError` when the volume is damaged where every start needs it, and with the device's own error when that
 * could not be read. Damage elsewhere comes up only when somebody looks there, and a system can start without it.
 */
export async function mountVolume(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  file: ToldFile,
  places = 0,
): Promise<SharedDisk> {
  const check = (disk: SharedDisk): void => lookAtNames(memory, at, disk)
  try {
    return await openWithRetries(memory, at, STORE_OWNER, file, places, check)
  } catch (error) {
    throw error instanceof VolumeError && file.unread ? file.unread.error : error
  }
}
function lookAtNames(memory: SharedArrayBuffer, at: KernelLayout, disk: SharedDisk): void {
  const files = new SharedStore(memory, at, STORE_OWNER)
  files.loader = disk.loader
  const found = newStat()
  const lost = NEEDED.find((path) => files.stat(ROOT_INO, path, true, found) === -StoreErrno.IO)
  if (lost !== undefined) throw new Damaged(`names on the way to ${lost}`)
}
