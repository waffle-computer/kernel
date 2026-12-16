import { objectFreeze } from "../../proc/intrinsics/core.js"
import { DeviceEndpoint, SlotKind, endpointInode } from "../../core/slot-kind.js"
import { SyntheticDirectory, syntheticFileFromCode } from "../../core/synthetic-files.js"
import { MAX_PTYS } from "../../core/tty-table-boot.js"
import { EventFdProcLabel } from "../../core/wasi/event-fd-constants.js"
import { TtyRole, type TtyTableView } from "../../proc/tty/table.js"
import type { VfsOpenFile } from "../ofd.js"
import type { CanonicalOfdResource } from "./canonical-ofd.js"
import { OfdResourceKind } from "./ofd-resource-kind.js"

/**
 * The fixed texts of `/proc/<pid>/fd/N`, `cwd` and `root`, as Linux's `fs/proc/fd.c` and
 * `d_path` print them. A stream the host serves has no Linux counterpart: it is an anonymous inode.
 */
const ProcLinkText = objectFreeze({
  ROOT: "/",
  PTMX: "/dev/ptmx",
  CONTROLLING_TTY: "/dev/tty",
  PTS_DIRECTORY: "/dev/pts/",
  NULL: "/dev/null",
  MEMFD_PREFIX: "/memfd:",
  DELETED: " (deleted)",
  HOST_STREAM: "anon_inode:[host-stream]",
} as const)

/** What link text reads beyond the description itself. */
export interface LinkTextSources {
  /** The path `file`'s inode has now, or undefined once nothing reaches it. */
  openFilePath(file: VfsOpenFile): Promise<Uint8Array | undefined>
  /** The `memfd_create` name of an anonymous file. */
  memfdName(file: VfsOpenFile): Uint8Array | undefined
  /** The descriptor owner's terminal table, which names a slave's `/dev/pts` index. */
  readonly ttyTable: TtyTableView | undefined
}

const utf8Encoder = new TextEncoder()

/** `/proc/<pid>/fd/N`'s text for a description: a name that grants nothing. */
export async function descriptorLinkText(
  resource: CanonicalOfdResource,
  sources: LinkTextSources,
): Promise<Uint8Array> {
  // A path-only description is named by the inode it names, as Linux's `O_PATH` link is.
  if (resource.kind === OfdResourceKind.VFS || resource.kind === OfdResourceKind.PATH) {
    return fileLinkText(resource.file, sources)
  }
  // A named FIFO's end is named by the FIFO, which its node retains.
  const fifo = resource.kind === OfdResourceKind.PIPE_END ? resource.fifo?.node.inode : undefined
  if (fifo) return fileLinkText(fifo, sources)
  return utf8Encoder.encode(endpointLinkText(resource, sources.ttyTable))
}

/** A path, with ` (deleted)` alone once nothing reaches the inode. */
export async function pathLinkText(path: Promise<Uint8Array | undefined>): Promise<Uint8Array> {
  return (await path) ?? utf8Encoder.encode(ProcLinkText.DELETED)
}

async function fileLinkText(file: VfsOpenFile, sources: LinkTextSources): Promise<Uint8Array> {
  const memfd = sources.memfdName(file)
  if (memfd === undefined) return pathLinkText(sources.openFilePath(file))
  const prefix = utf8Encoder.encode(ProcLinkText.MEMFD_PREFIX)
  const suffix = utf8Encoder.encode(ProcLinkText.DELETED)
  const out = new Uint8Array(prefix.byteLength + memfd.byteLength + suffix.byteLength)
  out.set(prefix, 0)
  out.set(memfd, prefix.byteLength)
  out.set(suffix, prefix.byteLength + memfd.byteLength)
  return out
}

function endpointLinkText(
  resource: Exclude<
    CanonicalOfdResource,
    { readonly kind: typeof OfdResourceKind.VFS | typeof OfdResourceKind.PATH }
  >,
  ttyTable: TtyTableView | undefined,
): string {
  switch (resource.kind) {
    case OfdResourceKind.PIPE_END:
      return `pipe:[${endpointInode(SlotKind.PIPE, resource.endpointId)}]`
    case OfdResourceKind.SOCKET_END:
      return `socket:[${endpointInode(SlotKind.SOCKET, resource.endpointId)}]`
    case OfdResourceKind.TTY:
      if (resource.role === TtyRole.MASTER) return ProcLinkText.PTMX
      if (resource.viaCtty) return ProcLinkText.CONTROLLING_TTY
      return slaveLinkText(resource.endpointId, ttyTable)
    case OfdResourceKind.DEVICE:
      return deviceLinkText(resource.deviceKind, resource.unit)
    case OfdResourceKind.EVENTFD:
      return EventFdProcLabel.EVENTFD
    case OfdResourceKind.TIMERFD:
      return EventFdProcLabel.TIMERFD
    case OfdResourceKind.SIGNALFD:
      return EventFdProcLabel.SIGNALFD
    case OfdResourceKind.EPOLL:
      return EventFdProcLabel.EPOLL
  }
}

/** A slave's `/dev/pts` entry, by the table slot that publishes its endpoint. */
function slaveLinkText(endpointId: number, ttyTable: TtyTableView | undefined): string {
  if (!ttyTable) return ProcLinkText.DELETED
  for (let slot = 0; slot < MAX_PTYS; slot++) {
    const snapshot = ttyTable.readSlot(slot)
    if (snapshot.live && snapshot.slaveEndpointId === endpointId >>> 0) {
      return `${ProcLinkText.PTS_DIRECTORY}${slot}`
    }
  }
  return ProcLinkText.DELETED
}

function deviceLinkText(deviceKind: number, unit: number): string {
  if (deviceKind === DeviceEndpoint.NULL) return ProcLinkText.NULL
  const synthetic = deviceKind === DeviceEndpoint.SYNTHETIC_FILE && syntheticFileFromCode(unit)
  if (synthetic) return `${SyntheticDirectory.PATH}/${synthetic}`
  return ProcLinkText.HOST_STREAM
}
