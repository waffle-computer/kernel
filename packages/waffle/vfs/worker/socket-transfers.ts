import { NET_SCM_MAX_FD, NET_LANE_PAYLOAD_BYTES } from "../../core/control/socket-limits.js"
import { OpenAccess } from "../../core/open-access.js"
import { UNRESTRICTED_GRANT } from "../kernel/grant.js"
import type { SocketScopeRegistry } from "./socket-scopes.js"
import { RIGHT_FD_READ, RIGHT_FD_SEEK } from "../../core/rights.js"
import { KERNEL_FIFO_HOLDER_PID } from "../../proc/identity.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import type { EndpointHoldHooks, HeldPipeRing } from "../kernel/endpoint-holds.js"
import {
  allocateDescriptionId,
  FD_RIGHT_READ,
  FD_RIGHT_SEEK,
  MAX_OPEN_FDS_PER_PROCESS,
  OfdResourceKind,
  CanonicalOfd,
  openRightsForAccess,
  type ProcessFdEntry,
  type ProcessFdTable,
  type FdSlotReservation,
} from "../kernel/ofd.js"
import type { FsContextTable } from "../kernel/process-table.js"
import type { HandledRequest } from "./page-replies.js"
import {
  KernelRequestType,
  kernelRequestGuard,
  type KernelRequestOf,
  type InstalledSocketFd,
  type ProcessContextRef,
  type ReceiveTransfer,
  type CancelTransfer,
  type ReceivedTransfer,
  type RetainTransfer,
} from "./protocol.js"

const operations = [
  KernelRequestType.OPEN_TRANSFER_FILE,
  KernelRequestType.SOCKET_CREDENTIALS,
  KernelRequestType.RETAIN_TRANSFER_FDS,
  KernelRequestType.RELEASE_TRANSFER_FDS,
  KernelRequestType.INSTALL_RECEIVED_FDS,
  KernelRequestType.CANCEL_RECEIVED_FDS,
  KernelRequestType.READ_TRANSFER_FILE,
  KernelRequestType.CLOSE_TRANSFER_HANDLE,
] as const
export type SocketTransferRequest = KernelRequestOf<(typeof operations)[number]>
export const isSocketTransferRequest = kernelRequestGuard(operations)

interface Held extends Pick<ProcessFdEntry, "ofd" | "grant" | "rights"> {
  ring?: HeldPipeRing
}
interface Batch {
  canceled?: string
  readonly entries: Held[]
  decision?: { readonly request: ReceiveTransfer; readonly result: Promise<ReceivedTransfer> }
}

function sourceEntry(table: ProcessFdTable, slot: InstalledSocketFd): Held {
  const { fd, slotIncarnation } = slot
  const entry = table.require(fd)
  if (fd >= MAX_OPEN_FDS_PER_PROCESS || entry.slotIncarnation !== slotIncarnation)
    throw new VfsErrnoError(Errno.EBADF, "Stale descriptor")
  const { ofd, grant, rights } = entry
  const res = ofd.resource
  if (
    res.kind === OfdResourceKind.VFS &&
    !res.file.directory &&
    !res.file.fifo &&
    !res.file.device &&
    !res.file.control
  )
    return { ofd, grant, rights }
  if (res.kind === OfdResourceKind.PIPE_END) {
    if (res.fifo) return { ofd, grant, rights }
    const ring = table.heldRing(ofd)
    if (ring) return { ofd, grant, rights, ring }
  }
  throw new VfsErrnoError(Errno.ENOTSUP, "Only files and served pipe ends may be transferred")
}

function readable(file: Held): boolean {
  const required = FD_RIGHT_READ | FD_RIGHT_SEEK
  const wasi = RIGHT_FD_READ | RIGHT_FD_SEEK
  return (
    file.ofd.resource.kind === OfdResourceKind.VFS &&
    (file.rights & required) === required &&
    (file.grant.base & wasi) === wasi
  )
}

function reserveSlots(table: ProcessFdTable, count: number): FdSlotReservation[] {
  const slots: FdSlotReservation[] = []
  try {
    let minimum = 0
    while (slots.length < count) {
      const slot = table.reserveSlot(minimum)
      slots.push(slot)
      minimum = slot.fd
    }
  } catch (error) {
    if (isVfsErrnoError(error) && error.errno === Errno.EMFILE) return slots
    for (const slot of slots) slot.release()
    throw error
  }
  return slots
}

/** All lookups and slot publication run in the filesystem worker. Only ring acquisition yields. */
export class SocketTransfers {
  private readonly batches = new Map<string, Batch>()
  private readonly handles = new Map<string, Held>()
  private readonly pending = new Map<string, AbortController>()
  constructor(
    private readonly processes: FsContextTable,
    private readonly hooks: EndpointHoldHooks,
    private readonly scopes: SocketScopeRegistry,
  ) {}

  private process(ref: ProcessContextRef) {
    const proc = this.processes.requireProcess(ref.contextKey)
    if (!proc.alive || proc.incarnation !== ref.contextIncarnation)
      throw new VfsErrnoError(Errno.ESRCH, "Retired socket caller")
    return proc
  }

  private handle(id: string): Held {
    const held = this.handles.get(id)
    if (!held) throw new VfsErrnoError(Errno.EBADF, "Closed transfer handle")
    return held
  }

  private async reserveRing(source: HeldPipeRing, pid: number): Promise<HeldPipeRing> {
    const holdId = allocateDescriptionId()
    const ring = await this.hooks.inherit(source, pid, holdId)
    return { ...source, holdId, kernelOwned: true, ring: { ...ring, directoryWake: false } }
  }

  private retire(ring: HeldPipeRing, unpinned: Promise<void> = Promise.resolve()) {
    return this.hooks.retire({ ...ring, unpinned })
  }

  /** Validate the whole vector before the first retain. Pin the source rings until the
   * kernel owns independent references, so even sender exit cannot end a queued pipe. */
  private async retainTransferFds({ token, source }: RetainTransfer) {
    const selected = this.sources(source)
    if (!selected.length || selected.length > NET_SCM_MAX_FD || this.batches.has(token))
      throw new VfsErrnoError(Errno.EINVAL, "Invalid rights batch")
    const entries: Held[] = selected.map(({ ofd, grant, rights }) => ({ ofd, grant, rights }))
    for (const { ofd } of entries) {
      ofd.retain()
      ofd.pinIo()
    }
    let kept = false
    try {
      for (const [index, entry] of selected.entries()) {
        if (entry.ring)
          entries[index]!.ring = await this.reserveRing(entry.ring, KERNEL_FIFO_HOLDER_PID)
      }
      this.batches.set(token, { entries })
      kept = true
    } finally {
      await Promise.all(entries.map(({ ofd }) => ofd.unpinIo()))
      if (!kept) await this.drop(entries)
    }
  }

  private sources(source: RetainTransfer["source"]) {
    if ("handles" in source) return source.handles.map((id) => this.handle(id))
    const table = this.process(source.context).fds
    return source.slots.map((slot) => sourceEntry(table, slot))
  }

  private async drop(entries: readonly Held[]) {
    const releases: Promise<void>[] = []
    for (const entry of entries) {
      if (entry.ring) releases.push(this.retire(entry.ring, entry.ofd.whenUnpinned()))
      releases.push(entry.ofd.drop())
    }
    await Promise.all(releases)
  }

  private async releaseTransferFds(token: string) {
    const batch = this.batches.get(token)
    if (!batch) return
    this.batches.delete(token)
    if (batch.decision) await batch.decision.result.catch(() => {})
    await this.drop(batch.entries)
  }

  /** A reserved prefix has one caller at a time. Keep the decision through a lost
   * reply, until the next peek/read of this batch or its final release. */
  private installReceivedFds(req: ReceiveTransfer) {
    const batch = this.batches.get(req.token)
    if (!batch) throw new VfsErrnoError(Errno.EBADF, "Expired rights batch")
    const previous = batch.decision
    if (previous?.request.transaction === req.transaction) {
      const owner = previous.request.context
      if (
        owner?.contextKey !== req.context?.contextKey ||
        owner?.contextIncarnation !== req.context?.contextIncarnation
      )
        throw new VfsErrnoError(Errno.EBADF, "Different receive context")
      return previous.result
    }
    if (batch.canceled === req.transaction)
      throw new VfsErrnoError(Errno.ECANCELED, "Canceled before installation")
    const cancel = new AbortController()
    this.pending.set(req.transaction, cancel)
    const entries = batch.entries.slice(0, req.capacity)
    const result = (
      req.context
        ? this.installSlots(entries, req.context, req.cloexec, cancel.signal)
        : this.installHandles(entries)
    ).finally(() => this.pending.delete(req.transaction))
    batch.decision = { request: req, result }
    return result
  }

  private cancelReceivedFds(req: CancelTransfer) {
    if ("token" in req) {
      const batch = this.batches.get(req.token)
      if (batch) batch.canceled = req.transaction
      this.pending.get(req.transaction)?.abort()
      return
    }
    const proc = this.processes.getProcess(req.context.contextKey)
    if (!proc || proc.incarnation !== req.context.contextIncarnation) return
    for (const slot of req.slots) proc.fds.closeIfCurrent(slot.fd, slot.slotIncarnation)
  }

  private async installSlots(
    entries: Held[],
    ref: ProcessContextRef,
    cloexec: boolean,
    signal: AbortSignal,
  ): Promise<ReceivedTransfer> {
    const proc = this.process(ref)
    const table = proc.fds
    const reserved = reserveSlots(table, entries.length)
    const rings = new Map<CanonicalOfd, HeldPipeRing>()
    const slots: InstalledSocketFd[] = []
    try {
      for (let index = 0; index < reserved.length; index++) {
        const { ofd, ring } = entries[index]!
        if (ring && !rings.has(ofd))
          rings.set(ofd, await this.reserveRing(ring, KERNEL_FIFO_HOLDER_PID))
      }
      if (signal.aborted || this.process(ref).fds !== table)
        throw new VfsErrnoError(Errno.ECANCELED, "Canceled descriptor installation")
      for (const [index, slot] of reserved.entries()) {
        const { ofd, grant, rights } = entries[index]!
        const fd = slot.commit(ofd, { grant, rights, retain: true, cloexec })
        slots.push({ fd, slotIncarnation: table.require(fd).slotIncarnation })
      }
      for (const [ofd, ring] of rings) {
        if (table.adoptReceivedRing(ofd, ring)) rings.delete(ofd)
      }
      return { slots, handles: [] }
    } catch (error) {
      for (const slot of slots) table.closeIfCurrent(slot.fd, slot.slotIncarnation)
      throw error
    } finally {
      for (const slot of reserved) slot.release()
      for (const ring of rings.values()) void this.retire(ring)
    }
  }

  private async installHandles(entries: Held[]): Promise<ReceivedTransfer> {
    const handles: ReceivedTransfer["handles"][number][] = []
    try {
      for (const entry of entries) {
        const held = { ...entry }
        if (entry.ring) held.ring = await this.reserveRing(entry.ring, KERNEL_FIFO_HOLDER_PID)
        const id = crypto.randomUUID()
        held.ofd.retain()
        this.handles.set(id, held)
        handles.push({
          id,
          readable: readable(held),
          pipe: held.ofd.resource.kind === OfdResourceKind.PIPE_END,
        })
      }
      return { handles, slots: [] }
    } catch (error) {
      await Promise.all(handles.map((h) => this.closeHandle(h.id)))
      throw error
    }
  }

  private async openHandle(options: import("./protocol.js").LocalBind) {
    const file = await this.scopes.openTransferFile(options)
    if (file.directory || file.fifo || file.device || file.control) {
      await file.close()
      throw new VfsErrnoError(Errno.ENOTSUP, "Expected a regular file")
    }
    const ofd = new CanonicalOfd({ kind: OfdResourceKind.VFS, file })
    const id = crypto.randomUUID()
    this.handles.set(id, {
      ofd,
      rights: openRightsForAccess(OpenAccess.READ),
      grant: UNRESTRICTED_GRANT,
    })
    return id
  }

  private async closeHandle(id: string) {
    const held = this.handles.get(id)
    if (!held) return
    this.handles.delete(id)
    await this.drop([held])
  }

  private async readFile({ id, length, offset }: { id: string; length: number; offset: bigint }) {
    const held = this.handle(id)
    const resource = held.ofd.resource
    if (!readable(held) || resource.kind !== OfdResourceKind.VFS)
      throw new VfsErrnoError(Errno.EACCES, "Missing positioned read grant")
    if (!Number.isInteger(length) || length < 0 || length > NET_LANE_PAYLOAD_BYTES || offset < 0n)
      throw new VfsErrnoError(Errno.EINVAL, "Invalid file range")
    const bytes = new Uint8Array(length)
    held.ofd.pinIo()
    try {
      return bytes.subarray(0, await resource.file.read(bytes, { offset }))
    } finally {
      await held.ofd.unpinIo()
    }
  }

  async closeAll() {
    await Promise.all(Array.from(this.handles.keys(), (id) => this.closeHandle(id)))
    await Promise.all(Array.from(this.batches.keys(), (id) => this.releaseTransferFds(id)))
  }

  async dispatch(req: SocketTransferRequest): Promise<HandledRequest> {
    const result = await this.run(req)
    const response = { id: req.id, ok: true as const, result }
    if (req.type === KernelRequestType.OPEN_TRANSFER_FILE && typeof result === "string")
      return {
        response,
        settle: async (delivered) => {
          if (!delivered) await this.closeHandle(result)
        },
      }
    if (req.type === KernelRequestType.RETAIN_TRANSFER_FDS)
      return {
        response,
        settle: async (delivered) => {
          if (!delivered) await this.releaseTransferFds(req.params.token)
        },
      }
    return { response }
  }

  private async run(req: SocketTransferRequest) {
    switch (req.type) {
      case KernelRequestType.OPEN_TRANSFER_FILE:
        return this.openHandle(req.params)
      case KernelRequestType.SOCKET_CREDENTIALS: {
        const { taskPid, caller } = this.process(req.params)
        return { pid: taskPid, uid: caller.uid, gid: caller.gid }
      }
      case KernelRequestType.RETAIN_TRANSFER_FDS:
        return this.retainTransferFds(req.params)
      case KernelRequestType.RELEASE_TRANSFER_FDS:
        return this.releaseTransferFds(req.params)
      case KernelRequestType.INSTALL_RECEIVED_FDS:
        return this.installReceivedFds(req.params)
      case KernelRequestType.CANCEL_RECEIVED_FDS:
        return this.cancelReceivedFds(req.params)
      case KernelRequestType.CLOSE_TRANSFER_HANDLE:
        return this.closeHandle(req.params)
      case KernelRequestType.READ_TRANSFER_FILE:
        return this.readFile(req.params)
    }
  }
}
