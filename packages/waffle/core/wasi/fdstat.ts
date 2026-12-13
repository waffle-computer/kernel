import { isCharacterDevice } from "../descriptor-binding.js"
import type { Descriptor } from "../descriptors.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../fd-flags.js"
import { ESTALE } from "../control/errno.js"
import { DescriptorSlotChanged } from "../relay/endpoint.js"
import { FilesystemError, type FileHandle, type FileSystem } from "../filesystem.js"
import { NodeKinds } from "../node-kinds.js"
import { EBADF, FT_CHAR, FT_DIR, FT_FILE, FT_SOCKET, FT_UNKNOWN, SUCCESS } from "./constants.js"
import { Fdstat } from "./layout.js"

/** F_GETFL checks the binding before reading flags. A replaced pipe reports EBADF. */
function statusFlags(fs: FileSystem, handle: FileHandle): number | undefined {
  try {
    return fs.getFileFlags?.(handle)
  } catch (error) {
    if (error instanceof FilesystemError && (error.errno === ESTALE || error.errno === EBADF))
      throw new DescriptorSlotChanged()
    throw error
  }
}

/** Write a live descriptor's Preview 1 fdstat using the status flags of its open description. */
export function writeFdstat(
  entry: Descriptor,
  fs: FileSystem,
  view: DataView,
  ptr: number,
): number {
  const resource = entry.resource
  let filetype = FT_FILE
  if (resource.kind === NodeKinds.TERMINAL) filetype = FT_CHAR
  else if (resource.kind === NodeKinds.DEVICE) filetype = resource.virtualFile ? FT_FILE : FT_CHAR
  else if (resource.kind === NodeKinds.DIRECTORY) filetype = FT_DIR
  else if (resource.kind === NodeKinds.SOCKET) filetype = resource.filetype?.() ?? FT_SOCKET
  else if (resource.kind === NodeKinds.PIPE) filetype = FT_UNKNOWN
  let fdflags = 0
  if (resource.kind === NodeKinds.FILE) {
    if (isCharacterDevice(resource)) filetype = FT_CHAR
    const live = statusFlags(fs, resource.handle)
    const base = resource.fdflags ?? 0
    fdflags =
      live !== undefined
        ? (base & ~(FDFLAG_APPEND | FDFLAG_NONBLOCK)) | live
        : (base & ~FDFLAG_APPEND) | (resource.append ? FDFLAG_APPEND : 0)
  } else if (
    resource.kind === NodeKinds.PIPE &&
    !resource.fifo &&
    resource.kernelHandle !== undefined
  ) {
    const live = statusFlags(fs, resource.kernelHandle)
    if (live === undefined) return EBADF
    fdflags = live & FDFLAG_NONBLOCK
  } else if (resource.kind === NodeKinds.SOCKET && resource.kernelHandle !== undefined) {
    const live = statusFlags(fs, resource.kernelHandle)
    fdflags = live !== undefined ? live & FDFLAG_NONBLOCK : (resource.fdflags ?? 0)
  } else if (resource.kind !== NodeKinds.DIRECTORY) {
    fdflags = resource.fdflags ?? 0
  }
  view.setUint8(ptr + Fdstat.Filetype, filetype)
  view.setUint16(ptr + Fdstat.Flags, fdflags, true)
  view.setBigUint64(ptr + Fdstat.RightsBase, entry.rightsBase, true)
  view.setBigUint64(ptr + Fdstat.RightsInheriting, entry.rightsInheriting, true)
  return SUCCESS
}
