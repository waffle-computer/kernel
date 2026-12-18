import { ESTALE, SUCCESS } from "../control/errno.js"
import { FilesystemError, type FileHandle, type FileSystem } from "../filesystem.js"
import { DescriptorSlotChanged } from "../relay/endpoint.js"

/** F_GETFL checks the binding before reading flags. A replaced slot reports ESTALE. */
export function statusFlags(fs: FileSystem, handle: FileHandle): number | undefined {
  try {
    return fs.getFileFlags?.(handle)
  } catch (error) {
    if (error instanceof FilesystemError && error.errno === ESTALE)
      throw new DescriptorSlotChanged()
    throw error
  }
}

/** F_SETFL, which checks the binding as F_GETFL does. Returns a WASI errno, `SUCCESS` when set. */
export function setStatusFlags(fs: FileSystem, handle: FileHandle, flags: number): number {
  const err = fs.setFileFlags?.(handle, flags)
  if (err === ESTALE) throw new DescriptorSlotChanged()
  return err ?? SUCCESS
}
