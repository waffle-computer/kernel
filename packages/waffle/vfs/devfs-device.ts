import { DeviceNumber } from "../core/filesystem.js"
import { NodeKinds } from "../core/node-kinds.js"
import { DriverKind, type FilesystemDriver, type InodeRecord } from "./types.js"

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
