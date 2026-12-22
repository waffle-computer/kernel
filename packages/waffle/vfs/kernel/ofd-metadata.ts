import {
  GrantTarget,
  UNRESTRICTED_GRANT,
  grantWithinKernelRights,
  type GrantTargetValue,
  type SlotGrant,
} from "./grant.js"
import { FDFLAG_APPEND, FDFLAG_NONBLOCK } from "../../core/fd-flags.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { OpenAccess, type OpenAccessValue } from "../../core/open-access.js"
import { DeviceEndpoint, endpointInode, SlotKind } from "../../core/slot-kind.js"
import type { EndpointHolds } from "./endpoint-holds.js"
import type { VfsOpenFile } from "../ofd.js"
import type { CallerContext, PathStat } from "../types.js"
import type { CanonicalOfd, CanonicalOfdResource } from "./ofd.js"
import { OfdResourceKind } from "./ofd-resource-kind.js"
import {
  FD_RIGHT_IOCTL,
  FD_RIGHT_LOCK,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_SOCK,
  FD_RIGHT_SOCK_SHUTDOWN,
  FD_RIGHT_STAT,
  FD_RIGHT_SYNC,
  FD_RIGHT_WRITE,
  STATUS_FLAG_APPEND,
  STATUS_FLAG_NONBLOCK,
  STATUS_FLAG_SYNC,
} from "./slot-table.js"

/** Default full monotonic descriptor rights bitmask (Fuchsia/WASI-style attenuation). */
export const FD_RIGHTS_ALL =
  FD_RIGHT_READ |
  FD_RIGHT_WRITE |
  FD_RIGHT_SEEK |
  FD_RIGHT_STAT |
  FD_RIGHT_SYNC |
  FD_RIGHT_LOCK |
  FD_RIGHT_IOCTL |
  FD_RIGHT_POLL |
  FD_RIGHT_SOCK |
  FD_RIGHT_SOCK_SHUTDOWN |
  FD_RIGHT_SET_FLAGS

/** Default kernel descriptor rights for an open of a regular file or directory. */
export function openRightsForAccess(access: OpenAccessValue, includeIoctl = false): bigint {
  // A path-only slot holds one right: `fstat`, and use as the directory of a `*at` call.
  if (access === OpenAccess.PATH) return FD_RIGHT_STAT
  let rights =
    FD_RIGHT_SEEK |
    FD_RIGHT_STAT |
    FD_RIGHT_SET_FLAGS |
    FD_RIGHT_LOCK |
    FD_RIGHT_SYNC |
    FD_RIGHT_POLL
  if (includeIoctl && access !== OpenAccess.SEARCH) rights |= FD_RIGHT_IOCTL
  if (access === OpenAccess.READ || access === OpenAccess.READWRITE) rights |= FD_RIGHT_READ
  if (access === OpenAccess.WRITE || access === OpenAccess.READWRITE) rights |= FD_RIGHT_WRITE
  return rights
}

const STATUS_FLAG_RDONLY = 0x0
const STATUS_FLAG_WRONLY = 0x1
const STATUS_FLAG_RDWR = 0x2

function accessStatusBits(ofd: CanonicalOfd): number {
  const access = ofd.access
  // Linux's `O_PATH` description has access mode 0, `O_RDONLY`'s.
  if (access === OpenAccess.READ || access === OpenAccess.PATH) return STATUS_FLAG_RDONLY
  if (access === OpenAccess.WRITE) return STATUS_FLAG_WRONLY
  return STATUS_FLAG_RDWR
}

/** The grant a new slot holds: the requested one (or unrestricted), within its kernel rights. */
export function installGrant(ofd: CanonicalOfd, rights: bigint, requested?: SlotGrant): SlotGrant {
  return grantWithinKernelRights(requested ?? UNRESTRICTED_GRANT, rights, grantTargetOf(ofd))
}

function grantTargetOf(ofd: CanonicalOfd): GrantTargetValue {
  const res = ofd.resource
  if (res.kind === OfdResourceKind.SOCKET_END) return GrantTarget.SOCKET
  if (res.kind === OfdResourceKind.PATH) return GrantTarget.PATH
  if (res.kind === OfdResourceKind.VFS && res.file.directory) return GrantTarget.DIRECTORY
  return GrantTarget.FILE
}

/** The access and mutable status flags returned by F_GETFL. */
export function statusFlags(ofd: CanonicalOfd, cell?: Int32Array): number {
  let flags = accessStatusBits(ofd)
  if (ofd.resource.kind === OfdResourceKind.PIPE_END && ofd.resource.flags) {
    if (!cell) throw new VfsErrnoError(Errno.EIO, "Pipe status cell is not mapped")
    return flags | (Atomics.load(cell, 0) & FDFLAG_NONBLOCK ? STATUS_FLAG_NONBLOCK : 0)
  }
  if (ofd.resource.kind === OfdResourceKind.TTY && ofd.resource.flags) {
    if (!cell) throw new VfsErrnoError(Errno.EIO, "Terminal status cell is not mapped")
    const live = Atomics.load(cell, 0)
    if ((live & FDFLAG_NONBLOCK) !== 0) flags |= STATUS_FLAG_NONBLOCK
    if ((live & FDFLAG_APPEND) !== 0) flags |= STATUS_FLAG_APPEND
    return flags
  }
  if (ofd.nonBlock) flags |= STATUS_FLAG_NONBLOCK
  if (ofd.append) flags |= STATUS_FLAG_APPEND
  if (ofd.resource.kind === OfdResourceKind.VFS) {
    if (ofd.resource.file.append) flags |= STATUS_FLAG_APPEND
    if (ofd.resource.file.syncOnWrite) flags |= STATUS_FLAG_SYNC
  }
  return flags
}

/** The inode a description stats as: its file, or a FIFO end's FIFO, which its node retains. */
export function statedFile(resource: CanonicalOfdResource): VfsOpenFile | undefined {
  if (resource.kind === OfdResourceKind.VFS || resource.kind === OfdResourceKind.PATH)
    return resource.file
  if (resource.kind === OfdResourceKind.PIPE_END) return resource.fifo?.node.inode
  return undefined
}

/** The inode number an endpoint without an inode reports: a pipe's or socket's own, which the
 * guest's `fstat` and the `/proc` link text also report, or else the description's id. */
function endpointIno(ofd: CanonicalOfd): bigint {
  const resource = ofd.resource
  if (resource.kind === OfdResourceKind.PIPE_END)
    return BigInt(endpointInode(SlotKind.PIPE, resource.endpointId))
  if (resource.kind === OfdResourceKind.SOCKET_END)
    return BigInt(endpointInode(SlotKind.SOCKET, resource.endpointId))
  return ofd.id
}

/** Endpoints without an inode report their own identity and the caller's credentials. */
export function endpointStat(ofd: CanonicalOfd, caller: CallerContext): PathStat {
  const kind: PathStat["kind"] =
    ofd.resource.kind === OfdResourceKind.SOCKET_END ? NodeKinds.SOCKET : NodeKinds.FIFO
  const mode = 0o600
  const now = BigInt(Date.now()) * 1_000_000n
  return {
    ino: endpointIno(ofd),
    dev: 0n,
    kind,
    mode,
    uid: caller.uid,
    gid: caller.gid,
    nlink: 1n,
    size: 0n,
    blocks: 0n,
    atimeNs: now,
    mtimeNs: now,
    ctimeNs: now,
    version: {
      file: `${ofd.resource.kind}:${ofd.id.toString(16)}`,
      entry: "",
      content: "0",
      metadata: "0",
    },
  }
}

/** A socket interest requires an epoll description. Neither it nor the endpoint can sleep. */
export function canRebindForWake(
  ofd: CanonicalOfd,
  holds: EndpointHolds<CanonicalOfd> | undefined,
): boolean {
  const resource = ofd.resource
  switch (resource.kind) {
    case OfdResourceKind.VFS:
      return (
        resource.file.nodeKind === NodeKinds.FILE || resource.file.nodeKind === NodeKinds.DIRECTORY
      )
    case OfdResourceKind.PATH:
      return true
    case OfdResourceKind.DEVICE:
      return (
        resource.deviceKind === DeviceEndpoint.NULL ||
        resource.deviceKind === DeviceEndpoint.SYNTHETIC_FILE
      )
    case OfdResourceKind.TTY:
      // Only holdEndpoint can bind a TTY description, and only to a TERMINAL hold.
      return holds?.holds(ofd) === true
    case OfdResourceKind.SOCKET_END:
    case OfdResourceKind.PIPE_END:
    case OfdResourceKind.SIGNALFD:
    case OfdResourceKind.EVENTFD:
    case OfdResourceKind.TIMERFD:
    case OfdResourceKind.EPOLL:
      return false
  }
}
