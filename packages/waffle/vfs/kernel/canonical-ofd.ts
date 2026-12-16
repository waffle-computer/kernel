import { OpenAccess } from "../../core/open-access.js"
import { PipeDirection } from "../../core/slot-kind.js"
import { PollEvent } from "../../core/wasi/poll-event.js"
import { Errno, VfsErrnoError } from "../errno.js"
import type { VfsOpenFile } from "../ofd.js"
import type { DescriptionCellBinding } from "./endpoint-resource.js"
import type { EpItem, EpollState } from "./epoll.js"
import { releaseEventfdState, type EventfdState } from "./eventfd.js"
import type { FifoEnd } from "./fifo.js"
import type { ProcessFdTable } from "./ofd.js"
import { OfdResourceKind } from "./ofd-resource-kind.js"
import type { SignalfdState } from "./signalfd.js"
import type { PinWordRegistry } from "./slot-table.js"
import { releaseTimerfdState, type TimerfdState } from "./timerfd.js"

export type CanonicalOfdResource =
  | { readonly kind: "vfs"; readonly file: VfsOpenFile }
  /** `file` retains the inode and its mount and serves no data (`OpenAccess.PATH`). */
  | { readonly kind: typeof OfdResourceKind.PATH; readonly file: VfsOpenFile }
  | {
      readonly kind: "pipe-end"
      readonly endpointId: number
      readonly direction: PipeDirection
      /**
       * A FIFO end the kernel holds: every lane reaches it through the relay, and `direction` names
       * its endpoint id (read for any end that can read), not everything it can do.
       */
      readonly fifo?: FifoEnd
      readonly flags?: DescriptionCellBinding
    }
  | { readonly kind: "socket-end"; readonly endpointId: number; readonly datagram: boolean }
  | {
      readonly kind: "tty"
      readonly endpointId: number
      readonly role: "master" | "slave"
      /** Opened through `/dev/tty`. */
      readonly viaCtty?: boolean
      /** Shared 4-byte open-description fdflags cell published by the installing lane. */
      readonly flags?: DescriptionCellBinding
    }
  | {
      readonly kind: "device"
      readonly deviceKind: number
      /** Which file or stream of the kind (`deviceUnitOf`); `0` names the kind itself. */
      readonly unit: number
      /**
       * A synthetic file's shared cursor, by the id its installing lane published it under: the
       * kernel relays the file's cursor operations to it for a lane that cannot map it.
       */
      readonly cursor?: DescriptionCellBinding
    }
  | { readonly kind: typeof OfdResourceKind.EVENTFD; readonly state: EventfdState }
  | { readonly kind: typeof OfdResourceKind.TIMERFD; readonly state: TimerfdState }
  | { readonly kind: typeof OfdResourceKind.SIGNALFD; readonly state: SignalfdState }
  | { readonly kind: typeof OfdResourceKind.EPOLL; readonly state: EpollState }

type DirectPlaneResourceKind = "pipe-end" | "socket-end" | "tty" | "device"

export interface LastRefDrop {
  readonly kind: DirectPlaneResourceKind
  readonly endpointId: number
  readonly descriptionId: bigint
  readonly slotDescId: number
  /** The page holds this cell until the last reference goes. */
  readonly cellId?: string
}

interface CanonicalOfdOptions {
  readonly label?: string
  readonly nonBlock?: boolean
  readonly append?: boolean
  readonly pinRegistry?: PinWordRegistry
  readonly onLastFdClosed?: (drop: LastRefDrop) => void
  readonly onLastRef?: (drop: LastRefDrop) => void
  readonly onFinalRelease?: (ofd: CanonicalOfd) => void
}

const MAX_SLOT_DESC_ID = 0x7fffffff
let nextCanonicalOfdId = 1n

/**
 * A new id from the description id space, for a kernel user of a pipe mapping that is not a
 * description, such as a FIFO's node: no description ever has it.
 */
export function allocateDescriptionId(): bigint {
  return nextCanonicalOfdId++
}
let nextSlotDescId = 1

function allocateSlotDescId(): number {
  const id = nextSlotDescId
  nextSlotDescId = id >= MAX_SLOT_DESC_ID ? 1 : id + 1
  return id
}

/** The description a filesystem open made: path-only for `OpenAccess.PATH`, else an open file. */
export function openedResource(file: VfsOpenFile): CanonicalOfdResource {
  if (file.access === OpenAccess.PATH) return { kind: OfdResourceKind.PATH, file }
  return { kind: OfdResourceKind.VFS, file }
}

/** Whether `resource` is a filesystem inode's description: an open file or a path-only one. */
export function holdsInode(
  resource: CanonicalOfdResource,
): resource is Extract<CanonicalOfdResource, { readonly file: VfsOpenFile }> {
  return resource.kind === OfdResourceKind.VFS || resource.kind === OfdResourceKind.PATH
}

function isDirectPlaneResource(
  resource: CanonicalOfdResource,
): resource is Extract<CanonicalOfdResource, { readonly kind: DirectPlaneResourceKind }> {
  return (
    resource.kind === OfdResourceKind.PIPE_END ||
    resource.kind === OfdResourceKind.SOCKET_END ||
    resource.kind === OfdResourceKind.TTY ||
    resource.kind === OfdResourceKind.DEVICE
  )
}

function buildLastRefDrop(ofd: CanonicalOfd): LastRefDrop | undefined {
  const res = ofd.resource
  if (!isDirectPlaneResource(res)) return undefined
  if (res.kind !== OfdResourceKind.DEVICE) {
    const cellId =
      res.kind === OfdResourceKind.PIPE_END || res.kind === OfdResourceKind.TTY
        ? res.flags?.id
        : undefined
    return {
      kind: res.kind,
      endpointId: res.endpointId,
      ...(cellId === undefined ? {} : { cellId }),
      descriptionId: ofd.id,
      slotDescId: ofd.slotDescId,
    }
  }
  return {
    kind: res.kind,
    endpointId: res.deviceKind,
    descriptionId: ofd.id,
    slotDescId: ofd.slotDescId,
    ...(res.cursor === undefined ? {} : { cellId: res.cursor.id }),
  }
}

/**
 * Refcounted kernel Open File Description (OFD) shared across `dup` and `fork` (Spec §14 K7).
 * Dropping the final reference tears down the underlying resource.
 */
export class CanonicalOfd {
  readonly id: bigint = nextCanonicalOfdId++
  readonly slotDescId: number = allocateSlotDescId()
  readonly resource: CanonicalOfdResource
  readonly label: string
  /** Single reverse index of `EpItem`s watching this OFD (including parent epolls). */
  readonly epollWatchers: Set<EpItem> = new Set()
  /** Once-only `epollRelease(ofd)` hook set when this OFD participates in epoll. */
  onEpollRelease?: ((ofd: CanonicalOfd) => void) | undefined
  nonBlock: boolean
  append: boolean

  private refs = 1
  private ioPins = 0
  private dropped = false
  private resourceClosed = false
  private pinRegistry: PinWordRegistry | undefined
  private onLastFdClosed: ((drop: LastRefDrop) => void) | undefined
  private onLastRef: ((drop: LastRefDrop) => void) | undefined
  private onFinalRelease: ((ofd: CanonicalOfd) => void) | undefined
  private ioPinsZeroResolvers: (() => void)[] = []
  private finalizePromise: Promise<void> | undefined
  private readonly boundTables = new Map<ProcessFdTable, number>()

  constructor(resource: CanonicalOfdResource, options?: CanonicalOfdOptions) {
    this.resource = resource
    this.label = options?.label ?? `${resource.kind}:${this.id.toString(16)}`
    // A path-only description keeps no status flags, as Linux keeps only `O_PATH_FLAGS`.
    const flagged = resource.kind !== OfdResourceKind.PATH
    this.nonBlock = flagged && Boolean(options?.nonBlock)
    this.append = flagged && Boolean(options?.append)
    this.pinRegistry = options?.pinRegistry
    this.onLastFdClosed = options?.onLastFdClosed
    this.onLastRef = options?.onLastRef
    this.onFinalRelease = options?.onFinalRelease
  }

  /** The open mode shared by every duplicate, independent of a slot's attenuated rights. */
  get access(): VfsOpenFile["access"] {
    const res = this.resource
    if (res.kind === OfdResourceKind.VFS || res.kind === OfdResourceKind.PATH)
      return res.file.access
    if (res.kind !== OfdResourceKind.PIPE_END) return OpenAccess.READWRITE
    if (res.fifo) return res.fifo.access
    return res.direction === PipeDirection.READ ? OpenAccess.READ : OpenAccess.WRITE
  }

  /** Attach default pin registry and close/drop callbacks when installed into a context table. */
  attachDropHooks(
    pinRegistry: PinWordRegistry | undefined,
    onLastRef: ((drop: LastRefDrop) => void) | undefined,
    onLastFdClosed?: (drop: LastRefDrop) => void,
    onFinalRelease?: (ofd: CanonicalOfd) => void,
  ): void {
    if (!this.pinRegistry && pinRegistry) this.pinRegistry = pinRegistry
    if (!this.onLastRef && onLastRef) this.onLastRef = onLastRef
    if (!this.onLastFdClosed && onLastFdClosed) this.onLastFdClosed = onLastFdClosed
    if (!this.onFinalRelease && onFinalRelease) this.onFinalRelease = onFinalRelease
  }

  /** Track a slot-table-backed descriptor entry referencing this OFD for shared flag updates. */
  bindSlotTable(table: ProcessFdTable): void {
    if (!table.slotTable) return
    this.boundTables.set(table, (this.boundTables.get(table) ?? 0) + 1)
  }

  /** Untrack a slot-table-backed descriptor entry when closed, replaced, or detached. */
  unbindSlotTable(table: ProcessFdTable): void {
    const count = this.boundTables.get(table)
    if (count === undefined) return
    if (count <= 1) {
      this.boundTables.delete(table)
      return
    }
    this.boundTables.set(table, count - 1)
  }

  /** An operation in flight pins this OFD: a kernel I/O pin or a lane's slot pin. */
  get pinned(): boolean {
    return this.ioPins > 0 || Boolean(this.pinRegistry?.isPinned(this.slotDescId))
  }

  /** Settles once neither a kernel I/O pin nor a lane's slot pin holds this OFD. */
  async whenUnpinned(): Promise<void> {
    await this.waitForIoPinsZero()
    await this.pinRegistry?.waitUntilUnpinned(this.slotDescId)
  }

  /** Republish every shared slot referencing this OFD across all bound context tables. */
  syncBoundSlotTables(): void {
    for (const table of this.boundTables.keys()) {
      table.syncAllSlotsForOfd(this)
    }
  }

  get refCount(): number {
    return this.refs
  }

  get isClosed(): boolean {
    return this.dropped
  }

  /** Retain an ownership reference (FD slot or fork/spawn clone). */
  retain(): void {
    if (this.dropped) throw new VfsErrnoError(Errno.EBADF, "Cannot retain dropped OFD")
    this.refs++
  }

  /** Pin an in-flight syscall without blocking stream/listener close wakeups on last FD drop. */
  pinIo(): void {
    if (this.dropped) throw new VfsErrnoError(Errno.EBADF, "Cannot pin dropped OFD")
    this.ioPins++
  }

  async unpinIo(): Promise<void> {
    if (this.ioPins > 0) this.ioPins--
    if (this.ioPins === 0 && this.ioPinsZeroResolvers.length > 0) {
      const resolvers = this.ioPinsZeroResolvers
      this.ioPinsZeroResolvers = []
      for (const resolve of resolvers) resolve()
    }
    if (!this.dropped || this.ioPins !== 0 || this.resourceClosed) return
    await this.finalizeOfdOnce()
  }

  async drop(): Promise<void> {
    if (this.dropped) return
    this.refs--
    if (this.refs > 0) return
    this.dropped = true
    if (isDirectPlaneResource(this.resource)) {
      const closing = buildLastRefDrop(this)
      if (closing) this.onLastFdClosed?.(closing)
    }
    await this.finalizeOfdOnce()
  }

  private waitForIoPinsZero(): Promise<void> {
    if (this.ioPins === 0) return Promise.resolve()
    return new Promise<void>((resolve) => {
      this.ioPinsZeroResolvers.push(resolve)
    })
  }

  private finalizeOfdOnce(): Promise<void> {
    if (this.finalizePromise) return this.finalizePromise
    this.finalizePromise = this.runFinalize()
    return this.finalizePromise
  }

  private async runFinalize(): Promise<void> {
    if (this.ioPins > 0) {
      await this.waitForIoPinsZero()
    }
    if (!holdsInode(this.resource) && this.pinRegistry) {
      await this.pinRegistry.waitUntilUnpinned(this.slotDescId)
    }
    if (this.resourceClosed) return
    this.resourceClosed = true
    this.onEpollRelease?.(this)
    const res = this.resource
    if (holdsInode(res)) {
      await res.file.close({ skipPosixRelease: true }).catch(() => {})
    } else if (res.kind === OfdResourceKind.EVENTFD) {
      releaseEventfdState(res.state)
    } else if (res.kind === OfdResourceKind.TIMERFD) {
      releaseTimerfdState(res.state)
    } else if (isDirectPlaneResource(res)) {
      const drop = buildLastRefDrop(this)
      if (drop) this.onLastRef?.(drop)
    }
    this.onFinalRelease?.(this)
  }

  readiness(): number {
    // Linux's poll finds no file behind an `O_PATH` descriptor, as behind a closed one.
    if (this.dropped || this.resource.kind === OfdResourceKind.PATH) return PollEvent.POLLNVAL
    if (this.resource.kind === OfdResourceKind.VFS) return PollEvent.POLLIN | PollEvent.POLLOUT
    return PollEvent.POLLIN
  }
}
