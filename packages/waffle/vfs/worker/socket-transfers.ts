import { NET_SCM_MAX_FD, NET_LANE_PAYLOAD_BYTES } from "../../core/control/socket-limits.js"
import { OpenAccess } from "../../core/open-access.js"
import { FileSeal, MEMFD_NAME_MAX } from "../../core/wasi/memfd-seals.js"
import type { VfsEngine } from "../engine.js"
import { reopenOpenFile } from "../engine-wasi-ops.js"
import { UNRESTRICTED_GRANT } from "../kernel/grant.js"
import type { VfsOpenFile } from "../ofd.js"
import { ROOT_CALLER } from "../types.js"
import type { SocketScopeRegistry } from "./socket-scopes.js"
import { PipeDirection } from "../../core/slot-kind.js"
import { allocatePipeId, pipeEndResource } from "../kernel/endpoint-resource.js"
import type { KernelEndpointHolds } from "./kernel-endpoint-holds.js"
import type { ReadFileHandleTable } from "../shared/read-rects.js"
import type { PipeRelayTarget } from "./pipe-ring-relay.js"
import {
  RIGHT_FD_WRITE,
  RIGHT_FD_FILESTAT_GET,
  RIGHT_FD_FDSTAT_SET_FLAGS,
  RIGHT_POLL_FD_READWRITE,
  RIGHT_FD_READ,
  RIGHT_FD_SEEK,
} from "../../core/rights.js"
import { KERNEL_FIFO_HOLDER_PID } from "../../proc/identity.js"
import { Errno, VfsErrnoError, isVfsErrnoError } from "../errno.js"
import { isKernelEventResource } from "../kernel/ofd-resource-kind.js"
import type { HeldPipeRing } from "../kernel/endpoint-holds.js"
import {
  allocateDescriptionId,
  FD_RIGHT_READ,
  FD_RIGHT_WRITE,
  endpointInstallOptions,
  FD_RIGHT_SEEK,
  MAX_OPEN_FDS_PER_PROCESS,
  OfdResourceKind,
  CanonicalOfd,
  type ProcessFdEntry,
  type ProcessFdTable,
  type FdSlotReservation,
} from "../kernel/ofd.js"
import { openRightsForAccess } from "../kernel/ofd-metadata.js"
import type { FsContextTable } from "../kernel/process-table.js"
import { okResponse, type HandledRequest } from "./page-replies.js"
import {
  KernelRequestType,
  kernelRequestGuard,
  type CreateTransferMemfd,
  type KernelRequestOf,
  type InstalledSocketFd,
  type ProcessContextRef,
  type ReceiveTransfer,
  type CancelTransfer,
  type ReceivedTransfer,
  type RetainTransfer,
  type TransferPipeIO,
} from "./protocol.js"

const utf8Encoder = new TextEncoder()
const DEFAULT_TRANSFER_MEMFD_NAME = "host"
const TRANSFER_MEMFD_SEALS = FileSeal.SHRINK | FileSeal.GROW | FileSeal.WRITE | FileSeal.SEAL

const operations = [
  KernelRequestType.OPEN_TRANSFER_FILE,
  KernelRequestType.CREATE_TRANSFER_MEMFD,
  KernelRequestType.RETAIN_TRANSFER_FILE,
  KernelRequestType.CREATE_TRANSFER_PIPE,
  KernelRequestType.TRANSFER_PIPE,
  KernelRequestType.CANCEL_TRANSFER_PIPE,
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
  if (isKernelEventResource(res)) return { ofd, grant, rights }
  throw new VfsErrnoError(
    Errno.ENOTSUP,
    "Only files, event descriptors, and served pipe ends may be transferred",
  )
}

function readable(file: Held): boolean {
  if (file.ofd.resource.kind === OfdResourceKind.PIPE_END)
    return Boolean(file.rights & FD_RIGHT_READ && file.grant.base & RIGHT_FD_READ)
  const required = FD_RIGHT_READ | FD_RIGHT_SEEK
  const wasi = RIGHT_FD_READ | RIGHT_FD_SEEK
  return (
    file.ofd.resource.kind === OfdResourceKind.VFS &&
    (file.rights & required) === required &&
    (file.grant.base & wasi) === wasi
  )
}

function pipeEnd(pipeId: number, ring: HeldPipeRing): Held {
  const resource = pipeEndResource(pipeId, ring.direction)
  const access = ring.direction === PipeDirection.READ ? RIGHT_FD_READ : RIGHT_FD_WRITE
  const base = access | RIGHT_FD_FILESTAT_GET | RIGHT_FD_FDSTAT_SET_FLAGS | RIGHT_POLL_FD_READWRITE
  const { rights, grant } = endpointInstallOptions(resource, { base, inheriting: 0n }, false)
  return { ofd: new CanonicalOfd(resource), ring, rights: rights!, grant: grant! }
}

function pipeTarget(held: Held, direction: PipeDirection): PipeRelayTarget {
  const resource = held.ofd.resource
  if (resource.kind !== OfdResourceKind.PIPE_END)
    throw new VfsErrnoError(Errno.EINVAL, "Expected a pipe")
  const reading = direction === PipeDirection.READ
  const right = reading ? FD_RIGHT_READ : FD_RIGHT_WRITE
  const grant = reading ? RIGHT_FD_READ : RIGHT_FD_WRITE
  if (!(held.rights & right) || !(held.grant.base & grant))
    throw new VfsErrnoError(Errno.EACCES, "Missing pipe grant")
  const fifo = resource.fifo
  const ring = fifo?.ring(direction)
  if (fifo && ring)
    return {
      adopted: true,
      ring,
      direction,
      user: fifo.mappingUser,
    }
  if (!held.ring || held.ring.direction !== direction)
    throw new VfsErrnoError(Errno.EBADF, "Invalid pipe end")
  return { ...held.ring, user: held.ring.holdId }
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

async function writeAllMemfdBytes(file: VfsOpenFile, bytes: Uint8Array): Promise<void> {
  let offset = 0
  while (offset < bytes.byteLength) {
    const chunk = offset === 0 ? bytes : bytes.subarray(offset)
    const written = await file.write(chunk)
    if (written <= 0 || written > chunk.byteLength) {
      throw new VfsErrnoError(Errno.EIO, "Short or zero-progress memfd write")
    }
    offset += written
  }
}

/** Transfer IDs own references independently of sender slots and queued messages. */
export class SocketTransfers {
  private readonly batches = new Map<string, Batch>()
  private readonly handles = new Map<string, Held>()
  private readonly pending = new Map<string, AbortController>()
  constructor(
    private readonly processes: FsContextTable,
    private readonly hooks: KernelEndpointHolds,
    private readonly scopes: SocketScopeRegistry,
    private readonly readHandles: ReadFileHandleTable,
    private readonly engine: VfsEngine,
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
    if (!ring) throw new VfsErrnoError(Errno.ENOTSUP, "The pipe is not served to the kernel")
    return { ...source, holdId, kernelOwned: true, ring: { ...ring, directoryWake: false } }
  }

  /** Release a ring reference, once nothing pins the description it came with, if any. */
  private retire(ring: HeldPipeRing, ofd?: CanonicalOfd) {
    return this.hooks.retire({
      ...ring,
      pinned: ofd?.pinned ?? false,
      unpinned: ofd?.whenUnpinned() ?? Promise.resolve(),
    })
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
      if (entry.ring) releases.push(this.retire(entry.ring, entry.ofd))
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

  private registerReadOnlyFileHandle(file: VfsOpenFile): string {
    const ofd = new CanonicalOfd({ kind: OfdResourceKind.VFS, file })
    const id = crypto.randomUUID()
    this.handles.set(id, {
      ofd,
      rights: openRightsForAccess(OpenAccess.READ),
      grant: UNRESTRICTED_GRANT,
    })
    return id
  }

  private async openHandle(options: import("./protocol.js").LocalBind) {
    const file = await this.scopes.openTransferFile(options)
    if (file.directory || file.fifo || file.device || file.control) {
      await file.close()
      throw new VfsErrnoError(Errno.ENOTSUP, "Expected a regular file")
    }
    try {
      return this.registerReadOnlyFileHandle(file)
    } catch (error) {
      await file.close({ skipPosixRelease: true }).catch(() => {})
      throw error
    }
  }

  private async createMemfd(params: CreateTransferMemfd) {
    const { bytes, name } = params
    if (!(bytes instanceof Uint8Array)) {
      throw new VfsErrnoError(Errno.EINVAL, "Expected a Uint8Array payload")
    }
    const rawName = name ?? DEFAULT_TRANSFER_MEMFD_NAME
    if (typeof rawName !== "string") {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid memfd name")
    }
    const nameBytes = utf8Encoder.encode(rawName)
    if (nameBytes.byteLength > MEMFD_NAME_MAX || nameBytes.includes(0)) {
      throw new VfsErrnoError(Errno.EINVAL, "Invalid memfd name")
    }
    const writable = this.engine.createMemfd(ROOT_CALLER, true, nameBytes)
    let readonly: VfsOpenFile | undefined
    let stored = false
    try {
      await writeAllMemfdBytes(writable, bytes)
      this.engine.addFileSeals(writable, TRANSFER_MEMFD_SEALS)
      readonly = await reopenOpenFile(
        this.engine,
        writable,
        { access: OpenAccess.READ },
        ROOT_CALLER,
      )
      const id = this.registerReadOnlyFileHandle(readonly)
      stored = true
      return id
    } finally {
      await writable.close({ skipPosixRelease: true }).catch(() => {})
      if (readonly && !stored) {
        await readonly.close({ skipPosixRelease: true }).catch(() => {})
      }
    }
  }

  private async retainFile(id: string) {
    const held = this.handle(id)
    const resource = held.ofd.resource
    if (
      resource.kind !== OfdResourceKind.VFS ||
      resource.file.directory ||
      resource.file.device ||
      resource.file.fifo ||
      resource.file.control
    )
      throw new VfsErrnoError(Errno.EINVAL, "Expected a regular file")
    if (!readable(held)) throw new VfsErrnoError(Errno.EACCES, "Missing positioned read grant")
    return this.readHandles.retainFile(resource.file)
  }

  private async createPipe(req: KernelRequestOf<typeof KernelRequestType.CREATE_TRANSFER_PIPE>) {
    const pipeId = allocatePipeId()
    const read = crypto.randomUUID(),
      write = crypto.randomUUID()
    const relay = await this.hooks.server()
    const [reader, writer] = relay.adoptServicePipe(req.params)
    this.handles.set(read, pipeEnd(pipeId, reader))
    this.handles.set(write, pipeEnd(pipeId, writer))
    return okResponse(req.id, { read, write }, async () => {
      await Promise.all([this.closeHandle(read), this.closeHandle(write)])
    })
  }

  private readonly pipeWaits = new Map<string, { token: string; controller: AbortController }>()
  private stopped = false
  endPipeWaits() {
    this.stopped = true
    for (const wait of this.pipeWaits.values()) wait.controller.abort()
  }

  private async transferPipe(req: TransferPipeIO) {
    const held = this.handle(req.id)
    const reading = "length" in req
    const target = pipeTarget(held, reading ? PipeDirection.READ : PipeDirection.WRITE)
    const length = reading ? req.length : req.data.length
    if (!Number.isSafeInteger(length) || length <= 0 || length > NET_LANE_PAYLOAD_BYTES)
      throw new VfsErrnoError(Errno.EINVAL, "Invalid pipe chunk")
    if (this.stopped) throw new VfsErrnoError(Errno.ECANCELED, "Pipe service stopped")
    if (this.pipeWaits.has(req.id)) throw new VfsErrnoError(Errno.EAGAIN, "Pipe transfer pending")
    const controller = new AbortController()
    this.pipeWaits.set(req.id, { controller, token: req.token })
    held.ofd.pinIo()
    try {
      const bytes = reading ? new Uint8Array(length) : req.data
      const relay = await this.hooks.server()
      const count = await relay.serviceIO(target, bytes, controller.signal)
      return reading ? bytes.subarray(0, count) : count
    } finally {
      this.pipeWaits.delete(req.id)
      await held.ofd.unpinIo()
    }
  }

  private async closeHandle(id: string) {
    this.pipeWaits.get(id)?.controller.abort()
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
    if (req.type === KernelRequestType.CREATE_TRANSFER_PIPE) return this.createPipe(req)
    if (req.type === KernelRequestType.RETAIN_TRANSFER_FILE) {
      const handle = await this.retainFile(req.params)
      return okResponse(req.id, handle, () => this.readHandles.close(handle))
    }
    if (req.type === KernelRequestType.TRANSFER_PIPE) {
      const result = await this.transferPipe(req.params)
      const reply = okResponse(req.id, result)
      if (typeof result === "number") return reply
      return { ...reply, transfer: [result.buffer] }
    }
    if (req.type === KernelRequestType.CANCEL_TRANSFER_PIPE) {
      const wait = this.pipeWaits.get(req.params.id)
      if (wait?.token === req.params.token) wait.controller.abort()
      return okResponse(req.id)
    }
    const { id } = req
    switch (req.type) {
      case KernelRequestType.OPEN_TRANSFER_FILE: {
        const file = await this.openHandle(req.params)
        return okResponse(id, file, () => this.closeHandle(file))
      }
      case KernelRequestType.CREATE_TRANSFER_MEMFD: {
        const handle = await this.createMemfd(req.params)
        return okResponse(id, handle, () => this.closeHandle(handle))
      }
      case KernelRequestType.SOCKET_CREDENTIALS: {
        const { taskPid, caller } = this.process(req.params)
        return okResponse(id, { pid: taskPid, uid: caller.uid, gid: caller.gid })
      }
      case KernelRequestType.RETAIN_TRANSFER_FDS:
        await this.retainTransferFds(req.params)
        return okResponse(id, undefined, () => this.releaseTransferFds(req.params.token))
      case KernelRequestType.RELEASE_TRANSFER_FDS:
        return okResponse(id, await this.releaseTransferFds(req.params))
      case KernelRequestType.INSTALL_RECEIVED_FDS:
        return okResponse(id, await this.installReceivedFds(req.params))
      case KernelRequestType.CANCEL_RECEIVED_FDS:
        return okResponse(id, this.cancelReceivedFds(req.params))
      case KernelRequestType.CLOSE_TRANSFER_HANDLE:
        return okResponse(id, await this.closeHandle(req.params))
      case KernelRequestType.READ_TRANSFER_FILE:
        return okResponse(id, await this.readFile(req.params))
    }
  }
}
