import { descriptorHandle, isCharacterDevice } from "../descriptor-binding.js"
import type { Descriptor, Resource } from "../descriptors.js"
import { descriptorFlagError, FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../fd-flags.js"
import { ENOTSUP, ESTALE } from "../control/errno.js"
import { DescriptorSlotChanged } from "../relay/endpoint.js"
import { FilesystemError, type FileHandle, type FileSystem } from "../filesystem.js"
import { NodeKinds } from "../node-kinds.js"
import { EBADF, FT_CHAR, FT_DIR, FT_FILE, FT_SOCKET, FT_UNKNOWN, SUCCESS } from "./constants.js"
import { inodeFiletype } from "./filestat.js"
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

function filetypeOf(resource: Resource): number {
  if (resource.kind === NodeKinds.FILE) return isCharacterDevice(resource) ? FT_CHAR : FT_FILE
  if (resource.kind === NodeKinds.TERMINAL) return FT_CHAR
  if (resource.kind === NodeKinds.DEVICE) return resource.virtualFile ? FT_FILE : FT_CHAR
  if (resource.kind === NodeKinds.DIRECTORY) return FT_DIR
  if (resource.kind === NodeKinds.SOCKET) return resource.filetype?.() ?? FT_SOCKET
  if (resource.kind === NodeKinds.PIPE) return FT_UNKNOWN
  return FT_FILE
}

/**
 * A path-only descriptor's filetype is that of the inode it names, which the kernel reported when
 * the descriptor was bound: reading it needs no right and no call. The page's record of a child's
 * slot does not know it.
 */
function descriptorFiletype(resource: Resource): number {
  if (resource.kind !== NodeKinds.PATH) return filetypeOf(resource)
  return resource.target === undefined ? FT_UNKNOWN : inodeFiletype(resource.target)
}

/** Read live open-description flags for a stream I/O blocking decision (`fd_read` / `fd_write`). */
export function liveStreamFlags(resource: Resource, fs: FileSystem): number {
  if (
    (resource.kind === NodeKinds.TERMINAL || resource.kind === NodeKinds.DEVICE) &&
    resource.kernelHandle !== undefined
  ) {
    return statusFlags(fs, resource.kernelHandle) ?? resource.fdflags ?? 0
  }
  if (resource.kind === NodeKinds.DIRECTORY || resource.kind === NodeKinds.PATH) return 0
  return resource.fdflags ?? 0
}

function readFdflags(entry: Descriptor, fs: FileSystem): number {
  const resource = entry.resource
  // A path-only description keeps no status flags (Linux drops all but `O_PATH_FLAGS`).
  if (resource.kind === NodeKinds.DIRECTORY || resource.kind === NodeKinds.PATH) return 0
  if (resource.kind === NodeKinds.FILE) {
    const live = statusFlags(fs, resource.handle)
    const base = resource.fdflags ?? 0
    if (live !== undefined) return (base & ~(FDFLAG_APPEND | FDFLAG_NONBLOCK)) | live
    return (base & ~FDFLAG_APPEND) | (resource.append ? FDFLAG_APPEND : 0)
  }
  if (resource.kind === NodeKinds.PIPE && !resource.fifo && resource.kernelHandle !== undefined) {
    const live = statusFlags(fs, resource.kernelHandle)
    return live === undefined ? -EBADF : live & FDFLAG_NONBLOCK
  }
  if (resource.kind === NodeKinds.SOCKET && resource.kernelHandle !== undefined) {
    const live = statusFlags(fs, resource.kernelHandle)
    return live !== undefined ? live & FDFLAG_NONBLOCK : (resource.fdflags ?? 0)
  }
  if (resource.kind === NodeKinds.TERMINAL && resource.kernelHandle !== undefined) {
    return statusFlags(fs, resource.kernelHandle) ?? resource.fdflags ?? 0
  }
  if (resource.kind === NodeKinds.DEVICE) {
    const handle = descriptorHandle(entry)
    const live = handle !== undefined ? statusFlags(fs, handle) : undefined
    return live ?? resource.fdflags ?? 0
  }
  return resource.fdflags ?? 0
}

/** Write a live descriptor's Preview 1 fdstat using the status flags of its open description. */
export function writeFdstat(
  entry: Descriptor,
  fs: FileSystem,
  view: DataView,
  ptr: number,
): number {
  const fdflags = readFdflags(entry, fs)
  if (fdflags < 0) return -fdflags
  view.setUint8(ptr + Fdstat.Filetype, descriptorFiletype(entry.resource))
  view.setUint16(ptr + Fdstat.Flags, fdflags, true)
  view.setBigUint64(ptr + Fdstat.RightsBase, entry.rightsBase, true)
  view.setBigUint64(ptr + Fdstat.RightsInheriting, entry.rightsInheriting, true)
  return SUCCESS
}

function setStreamFlags(
  resource: Extract<Resource, { readonly kind: "terminal" | "device" | "socket" | "pipe" }>,
  fs: FileSystem,
  handle: FileHandle | undefined,
  flags: number,
): number {
  const kernelBacked = resource.kernelHandle !== undefined && handle !== undefined
  if (
    flags &&
    !kernelBacked &&
    (resource.fdflags === undefined || !resource.tryRead || !resource.tryWrite)
  ) {
    return ENOTSUP
  }
  if (handle !== undefined) {
    const err = fs.setFileFlags?.(handle, flags)
    if (err) return err
  }
  if (resource.fdflags !== undefined) resource.fdflags = flags
  return SUCCESS
}

/** Update a live descriptor's open-description status flags (`fd_fdstat_set_flags`). */
export function setFdFlags(entry: Descriptor, fs: FileSystem, flags: number): number {
  const invalidFlags = descriptorFlagError(flags)
  if (invalidFlags) return invalidFlags
  const resource = entry.resource
  if (resource.kind === NodeKinds.FILE) {
    const err = fs.setFileFlags?.(resource.handle, flags)
    if (err) return err
    resource.fdflags = flags
    resource.append = (flags & FDFLAG_APPEND) !== 0
    return SUCCESS
  }
  if (resource.kind === NodeKinds.DIRECTORY) return SUCCESS
  if (resource.kind === NodeKinds.PATH) return EBADF
  if (resource.kind === NodeKinds.TERMINAL) {
    if (flags & ~(FDFLAG_APPEND | FDFLAG_NONBLOCK)) return ENOTSUP
    if (flags && resource.fdflags === undefined) return ENOTSUP
    if ((flags & FDFLAG_NONBLOCK) !== 0 && (!resource.tryRead || !resource.tryWrite)) {
      return ENOTSUP
    }
    // A direct terminal owns its shared fdflags cell. A relayed view updates it via F_SETFL.
    if (resource.kernelHandle !== undefined) {
      const err = fs.setFileFlags?.(resource.kernelHandle, flags)
      return err ?? SUCCESS
    }
    if (resource.fdflags !== undefined) resource.fdflags = flags
    return SUCCESS
  }
  if (flags & ~FDFLAG_NONBLOCK) return ENOTSUP
  if (resource.kind === NodeKinds.DEVICE) {
    return setStreamFlags(resource, fs, descriptorHandle(entry), flags)
  }
  // A direct pipe has no kernel handle. A relay updates the holder's word via F_SETFL.
  if (resource.kernelHandle !== undefined) {
    const err = fs.setFileFlags?.(resource.kernelHandle, flags)
    if (err) return err
    // By now another thread may have closed the pipe, and its word may serve a newer one.
    if (resource.kernelEndpoint?.pipeFlags?.kernelWrites) return SUCCESS
    if (resource.fdflags !== undefined) resource.fdflags = flags
    return SUCCESS
  }
  return setStreamFlags(resource, fs, undefined, flags)
}
