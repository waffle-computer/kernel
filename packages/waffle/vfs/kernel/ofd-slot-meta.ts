import type { PathTargetValue } from "../../core/node-kinds.js"
import { OpenAccess } from "../../core/open-access.js"
import { DeviceEndpoint, deviceEndpointId, PipeDirection } from "../../core/slot-kind.js"
import type { VfsOpenFile } from "../ofd.js"
import type { FifoEnd } from "./fifo.js"
import type { SlotGrant } from "./grant.js"
import type { CanonicalOfdResource } from "./ofd.js"
import { OfdResourceKind } from "./ofd-resource-kind.js"
import { SlotAccess, SlotKind, type SlotKindValue } from "./slot-table.js"

// How a description's resource appears in the shared slot table: its slot kind, endpoint id and
// the accesses a lane may make through it without asking the kernel.

/** Everything a lane needs to materialize slot `fd` (one describe lane operation). */
export interface SlotDescription {
  readonly fd: number
  /** The slot generation this description is exact for (`0` without a shared slot table). */
  readonly generation: number
  /** The open description the slot names, as the slot table publishes it. */
  readonly descId: number
  readonly slotIncarnation: number
  readonly kind: SlotKindValue
  readonly endpointId: number
  /** The slot's socket endpoint is a datagram socket; false for every other kind. */
  readonly datagram: boolean
  readonly cloexec: boolean
  /** The slot's published direct-plane access bits (`SlotAccess`) at `generation`. */
  readonly access: number
  readonly grant: SlotGrant
  /**
   * The endpoint's state lives in the realm that made it and no other lane can map it: a lane
   * that misses it reaches it through a relay instead of adopting it.
   */
  readonly relay: boolean
  /**
   * A relayed pipe end's ring notifies the process directory's wake word (`PipeRing`), so a lane
   * that relays it can wait on that word.
   */
  readonly directoryWake: boolean
  /** A terminal description opened through `/dev/tty`. */
  readonly viaCtty: boolean
  /**
   * Only the kernel serves the endpoint, to every lane (a FIFO end): its status flags
   * (`O_NONBLOCK`) are the kernel description's, which every lane reads and sets.
   */
  readonly kernelStatus: boolean
  readonly characterDevice: boolean
  /** A filesystem slot naming a directory, opened or path-only. */
  readonly directory: boolean
  /** The kind of inode a path-only slot names; undefined for every other slot. */
  readonly pathTarget: PathTargetValue | undefined
  /** A filesystem slot whose description appends. */
  readonly append: boolean
}

/**
 * The slot generations just before and just after one flag change (`F_SETFD`/`F_SETFL`), read in
 * the same kernel turn: a lane whose cached grant is exact for `before` stays exact for `after`,
 * because the change touched no grant.
 */
export interface GenerationStep {
  readonly before: number
  readonly after: number
}

const SLOT_ACCESS_ALL =
  SlotAccess.READ |
  SlotAccess.WRITE |
  SlotAccess.SEEK |
  SlotAccess.STAT |
  SlotAccess.DUP |
  SlotAccess.IOCTL |
  SlotAccess.CONNECT |
  SlotAccess.SYNC |
  SlotAccess.POLL |
  SlotAccess.LOCK |
  SlotAccess.SHUTDOWN |
  SlotAccess.SET_FLAGS

/** A path-only slot is only stated and duplicated; every other access goes to the kernel. */
const SLOT_ACCESS_PATH_ONLY = SlotAccess.STAT | SlotAccess.DUP

function accessMaskForDirection(direction: PipeDirection): number {
  if (direction === PipeDirection.READ) return SLOT_ACCESS_ALL & ~SlotAccess.WRITE
  return SLOT_ACCESS_ALL & ~SlotAccess.READ
}

function accessMaskForPipeEnd(direction: PipeDirection, fifo: FifoEnd | undefined): number {
  if (fifo?.access === OpenAccess.READWRITE) return SLOT_ACCESS_ALL
  return accessMaskForDirection(direction)
}

function accessMaskForVfs(access: VfsOpenFile["access"]): number {
  if (access === OpenAccess.READ) return SLOT_ACCESS_ALL & ~SlotAccess.WRITE
  if (access === OpenAccess.WRITE) return SLOT_ACCESS_ALL & ~SlotAccess.READ
  return SLOT_ACCESS_ALL
}

export function slotMetaForResource(
  resource: CanonicalOfdResource,
  slotDescId = 0,
): {
  readonly kind: SlotKindValue
  readonly endpointId: number
  readonly append: boolean
  readonly datagram: boolean
  readonly accessMask: number
  readonly relay: boolean
} {
  switch (resource.kind) {
    case OfdResourceKind.VFS:
      return {
        kind: SlotKind.VFS,
        endpointId: 0,
        append: resource.file.append,
        datagram: false,
        accessMask: accessMaskForVfs(resource.file.access),
        relay: false,
      }
    case OfdResourceKind.PATH:
      return {
        kind: SlotKind.PATH,
        endpointId: 0,
        append: false,
        datagram: false,
        accessMask: SLOT_ACCESS_PATH_ONLY,
        relay: false,
      }
    case OfdResourceKind.PIPE_END:
      return {
        kind: SlotKind.PIPE,
        endpointId: resource.endpointId,
        append: false,
        datagram: false,
        accessMask: accessMaskForPipeEnd(resource.direction, resource.fifo),
        relay: resource.fifo !== undefined,
      }
    case OfdResourceKind.SOCKET_END:
      return {
        kind: SlotKind.SOCKET,
        endpointId: resource.endpointId,
        append: false,
        datagram: resource.datagram,
        accessMask: SLOT_ACCESS_ALL,
        relay: false,
      }
    case OfdResourceKind.TTY:
      return {
        kind: SlotKind.TTY,
        endpointId: resource.endpointId,
        append: false,
        datagram: false,
        accessMask: SLOT_ACCESS_ALL,
        relay: false,
      }
    case OfdResourceKind.DEVICE:
      return {
        kind: SlotKind.DEVICE,
        endpointId: deviceEndpointId(resource.deviceKind, resource.unit),
        append: false,
        datagram: false,
        accessMask: SLOT_ACCESS_ALL,
        // A host stream's callbacks live in the realm that made it, and a synthetic file's shared
        // cursor in the realm that opened it: another lane reaches them only some other way.
        relay: resource.deviceKind === DeviceEndpoint.HOST_STREAM || resource.cursor !== undefined,
      }
    case OfdResourceKind.EVENTFD:
      return {
        kind: SlotKind.EVENTFD,
        endpointId: slotDescId,
        append: false,
        datagram: false,
        accessMask: SLOT_ACCESS_ALL & ~SlotAccess.SEEK,
        relay: false,
      }
    case OfdResourceKind.TIMERFD:
      return {
        kind: SlotKind.TIMERFD,
        endpointId: slotDescId,
        append: false,
        datagram: false,
        accessMask: SLOT_ACCESS_ALL & ~SlotAccess.SEEK,
        relay: false,
      }
    case OfdResourceKind.SIGNALFD:
      return {
        kind: SlotKind.SIGNALFD,
        endpointId: slotDescId,
        append: false,
        datagram: false,
        accessMask: SLOT_ACCESS_ALL & ~SlotAccess.SEEK,
        relay: false,
      }
    case OfdResourceKind.EPOLL:
      return {
        kind: SlotKind.EPOLL,
        endpointId: slotDescId,
        append: false,
        datagram: false,
        accessMask: SLOT_ACCESS_ALL & ~SlotAccess.SEEK,
        relay: false,
      }
  }
}
