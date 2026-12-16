import { DeviceNumber, ReservedDevice } from "../core/filesystem.js"
import { NodeKinds } from "../core/node-kinds.js"
import {
  FsMagic,
  pseudoFilesystem,
  statfsFlags,
  type FilesystemStatus,
  type FilesystemUsage,
} from "./kernel/statfs.js"
import { DriverKind, type FilesystemDriver, type InodeRecord, type MountFlags } from "./types.js"

const ordinaryDevice = Object.freeze({ zeroPosition: false, writeEmpty: false })
const zeroPosition = Object.freeze({ zeroPosition: true, writeEmpty: false })
const fullDevice = Object.freeze({ zeroPosition: true, writeEmpty: true })

export function openedDevice(driver: FilesystemDriver, inode: InodeRecord) {
  if (inode.kind !== NodeKinds.DEVICE) return undefined
  if (driver.kind !== DriverKind.DEVFS) return ordinaryDevice
  if (inode.rdev === DeviceNumber.FULL) return fullDevice
  if (inode.rdev === DeviceNumber.NULL || inode.rdev === DeviceNumber.ZERO) return zeroPosition
  return ordinaryDevice
}

/** devfs's mounts: its driver is read-only, and no mount of it asks for `noexec` or `nodev`. */
export const DEVFS_MOUNT_FLAGS: MountFlags = Object.freeze({
  readOnly: true,
  noexec: false,
  nodev: false,
})

/**
 * What `statfs` reports for devfs, which stands in for two Linux filesystems: devtmpfs, a tmpfs, at
 * `/dev` and devpts beneath `/dev/pts`. Neither stores anything.
 */
export const DevfsUsage = Object.freeze({
  DEV: pseudoFilesystem(FsMagic.TMPFS),
  PTS: pseudoFilesystem(FsMagic.DEVPTS),
})

/**
 * The `statfs` answer for a terminal or device descriptor, which reports devfs whatever mount it
 * came through, as its `fstat` reports `ReservedDevice.DEVFS`.
 */
export function devfsStatus(usage: FilesystemUsage): FilesystemStatus {
  return { usage, fsid: BigInt(ReservedDevice.DEVFS), flags: statfsFlags(DEVFS_MOUNT_FLAGS) }
}
