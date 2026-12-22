import { allocateSharedControl } from "../../memory/control.js"
import {
  GrantRevocation,
  GraphicsMessage,
  OPEN_CONTROL_BYTES,
  OpenClaim,
  OpenControl,
  OpenStatus,
  RECORD_RING_HEADER_BYTES,
  ReaderControl,
  ReaderLock,
  type GraphicsConnection,
  type GraphicsOpen,
  type SharedGraphicsBacking,
} from "../display/protocol.js"
import { createDisplayImports, guestOutput, guestSpan } from "../display/guest.js"
import {
  atomicsLoad,
  atomicsCompareExchange,
  atomicsExchange,
  atomicsStore,
  atomicsNotify,
  atomicsWait,
  dataViewSetUint32,
  dataViewGetUint32,
  DataViewConstructor,
  Int32ArrayConstructor,
  MapConstructor,
  mapGet,
  mapSet,
  mapSize,
  mapForEach,
  mapDelete,
  reflectApply,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
  Uint8ArrayConstructor,
  Uint32ArrayConstructor,
  objectCreate,
  rethrowStackExhaustion,
} from "../../proc/intrinsics.js"
import {
  gpuPayloadLayout,
  GPU_COMMAND_HEADER_BYTES,
  GPU_COMPLETION_HEADER_BYTES,
  GPU_HANDLE_BYTES,
} from "../display/generated/graphics-layout.js"
import { PayloadDirectory, terminalErrno } from "./payload.js"
import { RecordRing, RingResultKind, type RingReadResult } from "./ring.js"
import { LogicalAppend } from "./transport.js"
import { isProcessError, ProcessError } from "../../core/control/errors.js"
import { EBADF, EBUSY, EINVAL, EMFILE, ENOBUFS, ENODEV, EPIPE } from "../../core/control/errno.js"
import { GPU_CONNECTION_LIMIT, GPU_ERRNO, GPU_TERMINAL, GpuResourceError } from "./protocol.js"

interface GuestGpuConnection {
  readonly control: Int32Array
  readonly commands: RecordRing
  readonly replies: RecordRing
  readonly payload: PayloadDirectory
  readonly reader?: Int32Array
  closed: boolean
}

interface GpuConnectionRegistry {
  open(flags: number, ptr: number): number
  get(id: number): GuestGpuConnection
  close(id: number, terminalReason?: number): number
  dispose(reason: number): void
}

interface TransportContext {
  readonly connection: GraphicsConnection
  readonly revocation: Int32Array
  readonly memory: () => WebAssembly.Memory
  readonly live: () => void
  readonly send: (message: unknown) => void
  readonly synchronize: (entry: GuestGpuConnection) => void
}

interface GpuImportContext {
  readonly registry: GpuConnectionRegistry
  readonly memory: () => WebAssembly.Memory
  readonly live: () => void
  readonly synchronize: (entry: GuestGpuConnection) => void
}

/** The graphics half of one guest image. */
export interface GraphicsGuest {
  readonly imports: WebAssembly.Imports
  /** Close only this sibling Worker's local port without terminating shared process rings. */
  detach(): void
  dispose(signaled?: boolean): void
}

/** The registry of an image without a GPU: no device to open, so no connection ID is valid. */
const ABSENT_REGISTRY: GpuConnectionRegistry = {
  open: () => -ENODEV,
  get() {
    throw new ProcessError(EBADF, "No GPU connection exists without a graphics session")
  },
  close: () => -EBADF,
  dispose() {},
}

const minimum = Math.min
const now = performance.now.bind(performance)
const WAIT_SLICE_MS = 10

function terminalReasonOf(entry: GuestGpuConnection): number | undefined {
  return entry.commands.terminal()?.reason
}

function terminalErrnoOf(reason: number | undefined): number {
  return reason === GPU_TERMINAL.resource ? GPU_ERRNO.resource : GPU_ERRNO.terminal
}

function terminateEntry(entry: GuestGpuConnection, candidate: number): number {
  const reason = entry.commands.terminate(candidate).reason
  entry.replies.terminate(reason)
  entry.payload.mirror(reason)
  publishTerminal(entry, reason)
  return reason
}

/** The one `runtime_gpu` table. Its registry decides whether the image has a GPU. */
function createGpuImports(context: GpuImportContext): WebAssembly.ModuleImports {
  const { registry, memory, live, synchronize } = context
  const append = (id: number, ptr: number, length: number): number => {
    const bytes = guestSpan(memory, ptr, length)
    const entry = registry.get(id)
    if (entry.closed || terminalReasonOf(entry)) return terminalErrnoOf(terminalReasonOf(entry))
    const writer = new LogicalAppend(entry.commands, bytes)
    for (;;) {
      live()
      synchronize(entry)
      const seen = entry.commands.sequence()
      const result = writer.advance()
      if (result === "done") return 0
      if (result === "terminal") return terminalErrnoOf(terminalReasonOf(entry))
      if (result !== "progress") entry.commands.wait(seen, WAIT_SLICE_MS, live)
    }
  }

  const completions = (
    id: number,
    ptr: number,
    length: number,
    ns: bigint,
    written: number,
  ): number => {
    const destination = guestSpan(memory, ptr, length)
    const output = guestOutput(memory, written, Uint32ArrayConstructor.BYTES_PER_ELEMENT)
    const entry = registry.get(id)
    const reader = entry.reader
    if (
      reader &&
      atomicsCompareExchange(reader, ReaderControl.lock, ReaderLock.free, ReaderLock.held) !==
        ReaderLock.free
    ) {
      return -EBUSY
    }
    try {
      return awaitReplies(entry, destination, output, ns, live, synchronize)
    } finally {
      if (reader) atomicsStore(reader, ReaderControl.lock, ReaderLock.free)
    }
  }

  const payload = (id: number, handle: number, ptr: number, length: number): number => {
    const destination = guestSpan(memory, ptr, length)
    const bytes = guestSpan(memory, handle, GPU_HANDLE_BYTES)
    const view = new DataViewConstructor(
      typedArrayBuffer(bytes),
      typedArrayByteOffset(bytes),
      GPU_HANDLE_BYTES,
    )
    const identity = {
      id: dataViewGetUint32(view, 0, true),
      generation: dataViewGetUint32(view, Uint32ArrayConstructor.BYTES_PER_ELEMENT, true),
    }
    const entry = registry.get(id)
    if (entry.closed || terminalReasonOf(entry)) return terminalErrnoOf(terminalReasonOf(entry))
    return entry.payload.copyOnce(
      identity,
      destination,
      () => terminalReasonOf(entry),
      (candidate) => terminateEntry(entry, candidate),
    )
  }

  const invoke = (operation: () => number): number => {
    live()
    try {
      return operation()
    } catch (error) {
      rethrowStackExhaustion(error)
      live()
      if (error instanceof GpuResourceError) return GPU_ERRNO.resource
      return isProcessError(error) ? -error.errno : -EINVAL
    }
  }

  return {
    open: (flags: number, ptr: number) => invoke(() => registry.open(flags, ptr)),
    append: (id: number, ptr: number, length: number) => invoke(() => append(id, ptr, length)),
    completions: (id: number, ptr: number, length: number, ns: bigint, written: number) =>
      invoke(() => completions(id, ptr, length, ns, written)),
    payload: (id: number, handle: number, ptr: number, length: number) =>
      invoke(() => payload(id, handle, ptr, length)),
    close: (id: number) => invoke(() => registry.close(id)),
  }
}

/** `runtime_gpu` for an image without a graphics session, where `open` finds no device. */
export function createAbsentGraphicsGuest(
  memory: () => WebAssembly.Memory,
  live: () => void,
): GraphicsGuest {
  const imports: WebAssembly.Imports = objectCreate(null)
  imports.runtime_gpu = createGpuImports({
    registry: ABSENT_REGISTRY,
    memory,
    live,
    synchronize() {},
  })
  return { imports, detach() {}, dispose() {} }
}

/** Capture the actual port hooks at bootstrap, before any executor/guest runs. */
export function createGraphicsGuest(
  connection: GraphicsConnection,
  memory: () => WebAssembly.Memory,
  live: () => void,
): GraphicsGuest {
  const port = connection.port
  const revocation = new Int32ArrayConstructor(connection.revocation)
  const sendMethod = port.postMessage
  const closeMethod = port.close
  const send = (message: unknown) => reflectApply(sendMethod, port, [message])
  const synchronize = (entry: GuestGpuConnection): void => {
    if (!atomicsLoad(revocation, GrantRevocation.flag)) return
    terminateEntry(entry, GPU_TERMINAL.revoked)
  }
  const context: TransportContext = { connection, revocation, memory, live, send, synchronize }
  const registry = createRegistry(context)

  const imports: WebAssembly.Imports = objectCreate(null)
  if (!connection.primary) imports.runtime_window = createDisplayImports(connection, memory, live)
  imports.runtime_gpu = createGpuImports({ registry, memory, live, synchronize })

  return {
    imports,
    detach() {
      reflectApply(closeMethod, port, [])
    },
    dispose(signaled = false) {
      const reason = signaled ? GPU_TERMINAL.revoked : GPU_TERMINAL.closed
      try {
        registry.dispose(reason)
      } finally {
        reflectApply(closeMethod, port, [])
      }
    },
  }
}

function createRegistry(context: TransportContext): GpuConnectionRegistry {
  const { connection } = context
  if (!connection.gpu) return ABSENT_REGISTRY
  if (connection.shared) return createSharedRegistry(context, connection.shared)
  return createLocalRegistry(context)
}

function createSharedRegistry(
  context: TransportContext,
  shared: SharedGraphicsBacking,
): GpuConnectionRegistry {
  const { revocation, memory, live, send, synchronize } = context
  const entry: GuestGpuConnection = {
    control: new Int32ArrayConstructor(shared.control),
    commands: new RecordRing(shared.commands, GPU_COMMAND_HEADER_BYTES),
    replies: new RecordRing(shared.replies, GPU_COMPLETION_HEADER_BYTES),
    payload: new PayloadDirectory(shared.arena),
    reader: new Int32ArrayConstructor(shared.readerControl),
    closed: false,
  }

  const contendingOpenErrno = (previous: number): number => {
    if (atomicsLoad(revocation, GrantRevocation.flag)) return GPU_ERRNO.terminal
    const status = atomicsLoad(entry.control, OpenControl.status)
    if (previous === OpenClaim.closed) return GPU_ERRNO.terminal
    if (previous === OpenClaim.failed) return status < 0 ? status : GPU_ERRNO.terminal
    if (status < 0) return status
    const reason = terminalReasonOf(entry)
    return reason !== undefined ? terminalErrnoOf(reason) : -EMFILE
  }

  const waitOpenStatus = (): number => {
    while (atomicsLoad(entry.control, OpenControl.status) === OpenStatus.pending) {
      live()
      synchronize(entry)
      atomicsWait(entry.control, OpenControl.status, OpenStatus.pending, WAIT_SLICE_MS)
    }
    live()
    return atomicsLoad(entry.control, OpenControl.status)
  }

  const retireShared = (reason: number, ignoreSendError: boolean): void => {
    const previous = atomicsExchange(entry.control, OpenControl.claim, OpenClaim.closed)
    terminateEntry(entry, reason)
    if (previous === OpenClaim.closed) return
    try {
      send({ __proto__: null, type: GraphicsMessage.CLOSE, id: shared.id })
    } catch (error) {
      if (!ignoreSendError) throw error
    }
  }

  const open = (flags: number, ptr: number): number => {
    const output = guestOutput(memory, ptr, Uint32ArrayConstructor.BYTES_PER_ELEMENT)
    if (flags !== 0) return GPU_ERRNO.invalid
    if (atomicsLoad(revocation, GrantRevocation.flag)) {
      synchronize(entry)
      return GPU_ERRNO.terminal
    }
    const priorStatus = atomicsLoad(entry.control, OpenControl.status)
    if (priorStatus < 0) return priorStatus
    const previous = atomicsCompareExchange(
      entry.control,
      OpenControl.claim,
      OpenClaim.unopened,
      OpenClaim.opening,
    )
    if (previous !== OpenClaim.unopened) return contendingOpenErrno(previous)
    const message: GraphicsOpen = {
      type: GraphicsMessage.OPEN,
      id: shared.id,
      control: shared.control,
      commands: shared.commands,
      replies: shared.replies,
      arena: shared.arena,
    }
    try {
      send(message)
    } catch (error) {
      rethrowStackExhaustion(error)
      terminateEntry(entry, GPU_TERMINAL.service)
      atomicsCompareExchange(entry.control, OpenControl.claim, OpenClaim.opening, OpenClaim.failed)
      return atomicsLoad(entry.control, OpenControl.status)
    }
    const status = waitOpenStatus()
    if (status < 0) {
      atomicsCompareExchange(entry.control, OpenControl.claim, OpenClaim.opening, OpenClaim.failed)
      return status
    }
    atomicsCompareExchange(entry.control, OpenControl.claim, OpenClaim.opening, OpenClaim.open)
    dataViewSetUint32(output, 0, shared.id, true)
    return 0
  }

  const get = (id: number): GuestGpuConnection => {
    if (id !== shared.id) throw new ProcessError(EBADF, "Unknown GPU connection")
    const claim = atomicsLoad(entry.control, OpenControl.claim)
    if (claim === OpenClaim.unopened || claim === OpenClaim.failed) {
      throw new ProcessError(EBADF, "Unknown GPU connection")
    }
    if (
      claim === OpenClaim.opening &&
      atomicsLoad(entry.control, OpenControl.status) === OpenStatus.pending
    ) {
      throw new ProcessError(EBADF, "Unknown GPU connection")
    }
    synchronize(entry)
    return entry
  }

  const close = (id: number, terminalReason: number = GPU_TERMINAL.closed): number => {
    if (id !== shared.id) return -EBADF
    const claim = atomicsLoad(entry.control, OpenControl.claim)
    if (claim === OpenClaim.unopened || claim === OpenClaim.failed) return -EBADF
    if (claim === OpenClaim.closed) return 0
    if (
      claim === OpenClaim.opening &&
      atomicsLoad(entry.control, OpenControl.status) === OpenStatus.pending
    ) {
      return -EBADF
    }
    retireShared(terminalReason, false)
    return 0
  }

  const dispose = (reason: number): void => {
    const claim = atomicsLoad(entry.control, OpenControl.claim)
    if (claim === OpenClaim.open || claim === OpenClaim.opening) retireShared(reason, true)
  }

  return { open, get, close, dispose }
}

function createLocalRegistry(context: TransportContext): GpuConnectionRegistry {
  const { connection, revocation, memory, live, send, synchronize } = context
  const connectionLimit = connection.primary ? 1 : GPU_CONNECTION_LIMIT
  const connections = new MapConstructor<number, GuestGpuConnection>()
  let next = 1

  const get = (id: number): GuestGpuConnection => {
    const entry = mapGet(connections, id)
    if (!entry) {
      throw new ProcessError(id > 0 && id < next ? EPIPE : EBADF, "Unknown GPU connection")
    }
    synchronize(entry)
    return entry
  }

  const close = (id: number, terminalReason: number = GPU_TERMINAL.closed): number => {
    const entry = mapGet(connections, id)
    if (!entry) return id > 0 && id < next ? 0 : -EBADF
    entry.closed = true
    terminateEntry(entry, terminalReason)
    mapDelete(connections, id)
    send({ __proto__: null, type: GraphicsMessage.CLOSE, id })
    return 0
  }

  const open = (flags: number, ptr: number): number => {
    const output = guestOutput(memory, ptr, Uint32ArrayConstructor.BYTES_PER_ELEMENT)
    if (flags !== 0) return GPU_ERRNO.invalid
    if (atomicsLoad(revocation, GrantRevocation.flag)) return GPU_ERRNO.terminal
    if (mapSize(connections) >= connectionLimit || next > 0xffffffff) return -EMFILE
    // Admission happens before each fixed backing is constructed. Failed partial opens
    // deliberately consume the incarnation's monotonic control grant.
    const control = allocateSharedControl(OPEN_CONTROL_BYTES)
    const commands = allocateSharedControl(connection.commandBytes + RECORD_RING_HEADER_BYTES)
    const replies = allocateSharedControl(connection.completionBytes + RECORD_RING_HEADER_BYTES)
    const arena = allocateSharedControl(gpuPayloadLayout.byteLength)
    const entry: GuestGpuConnection = {
      control: new Int32ArrayConstructor(control),
      commands: new RecordRing(commands, GPU_COMMAND_HEADER_BYTES),
      replies: new RecordRing(replies, GPU_COMPLETION_HEADER_BYTES),
      payload: new PayloadDirectory(arena),
      closed: false,
    }
    const id = next++
    mapSet(connections, id, entry)
    const message: GraphicsOpen = {
      type: GraphicsMessage.OPEN,
      id,
      control,
      commands,
      replies,
      arena,
    }
    try {
      send(message)
    } catch (error) {
      rethrowStackExhaustion(error)
      entry.closed = true
      terminateEntry(entry, GPU_TERMINAL.service)
      mapDelete(connections, id)
      return atomicsLoad(entry.control, OpenControl.status)
    }
    while (atomicsLoad(entry.control, OpenControl.status) === OpenStatus.pending) {
      live()
      synchronize(entry)
      atomicsWait(entry.control, OpenControl.status, OpenStatus.pending, WAIT_SLICE_MS)
    }
    live()
    const status = atomicsLoad(entry.control, OpenControl.status)
    if (status < 0) {
      mapDelete(connections, id)
      return status
    }
    dataViewSetUint32(output, 0, id, true)
    return 0
  }

  const dispose = (reason: number): void => {
    mapForEach(connections, (entry, id) => {
      if (entry.closed) return
      try {
        close(id, reason)
      } catch {
        /* Continue retiring the remaining connections. */
      }
    })
  }

  return { open, get, close, dispose }
}

function awaitReplies(
  entry: GuestGpuConnection,
  destination: Uint8Array,
  output: DataView,
  ns: bigint,
  live: () => void,
  synchronize: (entry: GuestGpuConnection) => void,
): number {
  const deadline = ns < 0n ? Infinity : now() + Number(ns) / 1e6
  for (;;) {
    live()
    synchronize(entry)
    const seen = entry.replies.sequence()
    const result = drainReplies(entry, destination)
    if (result !== 0) {
      if (result > 0) dataViewSetUint32(output, 0, result, true)
      return result > 0 ? 0 : result
    }
    const remaining = deadline - now()
    if (remaining <= 0) {
      dataViewSetUint32(output, 0, 0, true)
      return 0
    }
    entry.replies.wait(seen, minimum(WAIT_SLICE_MS, remaining), live)
  }
}

/**
 * Bytes drained, 0 while the connection is live and has nothing committed, or a negative errno.
 * Only the reply ring decides the terminal errno: the service terminates the command ring before
 * it publishes the closed reply, and `readInto` reports terminal only after every committed
 * reply, including that closed record, has drained.
 */
function drainReplies(entry: GuestGpuConnection, destination: Uint8Array): number {
  let written = 0
  while (written < typedArrayLength(destination)) {
    const output = new Uint8ArrayConstructor(
      typedArrayBuffer(destination),
      typedArrayByteOffset(destination) + written,
      typedArrayLength(destination) - written,
    )
    const result = entry.replies.readInto(output)
    if (result.kind !== RingResultKind.record) return written || emptyDrain(result)
    written += result.bytes
  }
  return written || -ENOBUFS
}

function emptyDrain(
  result: Exclude<RingReadResult, { kind: typeof RingResultKind.record }>,
): number {
  if (result.kind === RingResultKind.short) return -ENOBUFS
  return result.kind === RingResultKind.terminal ? terminalErrno(result.reason) : 0
}

function publishTerminal(entry: GuestGpuConnection, reason: number): void {
  atomicsStore(entry.control, OpenControl.reason, reason)
  let previous = atomicsLoad(entry.control, OpenControl.status)
  while (previous >= 0) {
    const observed = atomicsCompareExchange(
      entry.control,
      OpenControl.status,
      previous,
      terminalErrno(reason),
    )
    if (observed === previous) break
    previous = observed
  }
  atomicsNotify(entry.control, OpenControl.status)
}
