import { DeviceEndpoint } from "../../core/slot-kind.js"
import { TtyRole } from "../../proc/tty/table.js"
import { DevfsUsage, devfsStatus } from "../devfs-device.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { FsMagic, pseudoFilesystem, StatfsFlag, type FilesystemStatus } from "./statfs.js"
import type { CanonicalOfdResource } from "./canonical-ofd.js"
import { isKernelEventResource, OfdResourceKind } from "./ofd-resource-kind.js"

/** A Linux pseudo filesystem a description with no inode belongs to: no mount, no flags. */
function pseudoStatus(type: bigint): FilesystemStatus {
  return { usage: pseudoFilesystem(type), fsid: 0n, flags: StatfsFlag.VALID }
}

const PIPE_STATUS = pseudoStatus(FsMagic.PIPEFS)
const SOCKET_STATUS = pseudoStatus(FsMagic.SOCKFS)
const ANON_INODE_STATUS = pseudoStatus(FsMagic.ANON_INODE_FS)

/**
 * `fstatfs` of a description whose file lives on no mounted filesystem, as Linux answers for its
 * kind: pipes, sockets and event descriptors on their pseudo filesystems, a terminal like the devfs
 * path it came from (a slave on devpts, a master or `/dev/tty` on `/dev`) and the null device on
 * `/dev`. A synthetic file or a host stream is a file the runtime answers itself, with no
 * filesystem behind it, and answers `ENOSYS`.
 */
export function descriptionStatfs(resource: CanonicalOfdResource): FilesystemStatus {
  if (isKernelEventResource(resource)) return ANON_INODE_STATUS
  if (resource.kind === OfdResourceKind.PIPE_END) return PIPE_STATUS
  if (resource.kind === OfdResourceKind.SOCKET_END) return SOCKET_STATUS
  if (resource.kind === OfdResourceKind.TTY) {
    const slave = resource.role === TtyRole.SLAVE && resource.viaCtty !== true
    return devfsStatus(slave ? DevfsUsage.PTS : DevfsUsage.DEV)
  }
  if (resource.kind === OfdResourceKind.DEVICE && resource.deviceKind === DeviceEndpoint.NULL) {
    return devfsStatus(DevfsUsage.DEV)
  }
  throw new VfsErrnoError(Errno.ENOSYS, "The descriptor's file is on no filesystem")
}
