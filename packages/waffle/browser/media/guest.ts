import {
  GrantRevocation,
  OpenClaim,
  OpenControl,
  OpenStatus,
  ReaderControl,
  ReaderLock,
} from "../display/protocol.js"
import { guestOutput, guestSpan } from "../display/guest.js"
import {
  GPU_COMMAND_HEADER_BYTES,
  GPU_COMPLETION_HEADER_BYTES,
} from "../display/generated/graphics-layout.js"
import { terminalErrno } from "../gpu/payload.js"
import { GPU_ERRNO, GPU_TERMINAL, GpuResourceError } from "../gpu/protocol.js"
import { RecordRing, RingResultKind } from "../gpu/ring.js"
import { LogicalAppend } from "../gpu/transport.js"
import { ProcessError } from "../../core/control/errors.js"
import { EBADF, EBUSY, EINTR, EINVAL, EMFILE, ENOBUFS, ENODEV } from "../../core/control/errno.js"
import {
  atomicsCompareExchange,
  atomicsExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsStore,
  atomicsWait,
  DataViewConstructor,
  dataViewGetUint32,
  dataViewSetUint32,
  Int32ArrayConstructor,
  mathMin,
  NumberConstructor,
  objectCreate,
  performanceNow,
  reflectApply,
  rethrowStackExhaustion,
  sharedArrayBufferByteLength,
  typedArrayBuffer,
  typedArrayByteOffset,
  typedArrayLength,
  Uint8ArrayConstructor,
  Uint32ArrayConstructor,
} from "../../proc/intrinsics.js"
import { MediaArena } from "./arena.js"
import {
  MEDIA_ARENA_LAYOUT,
  MEDIA_ERRNO,
  MEDIA_IMPORT_MODULE,
  MediaArenaRole,
  MediaMessageType,
  type MediaConnection,
  type MediaOpen,
} from "./protocol.js"

const WAIT_SLICE_MS = 10
const U32_BYTES = Uint32ArrayConstructor.BYTES_PER_ELEMENT
const I32_BYTES = Int32ArrayConstructor.BYTES_PER_ELEMENT

/** Optional signal-delivery hooks matching `browser/worker/process-bindings.ts`. */
export interface MediaSignalHooks {
  readonly interruptPending?: () => boolean
  readonly signalDispatcher?: () => void
}

interface GuestMediaConnection {
  readonly control: Int32Array
  readonly reader: Int32Array
  readonly commands: RecordRing
  readonly replies: RecordRing
  readonly uploadArena: MediaArena
  readonly downloadArena: MediaArena
  closed: boolean
}

interface MediaConnectionRegistry {
  open(flags: number, outPtr: number): number
  get(id: number): GuestMediaConnection
  close(id: number, terminalReason?: number): number
  dispose(reason: number): void
}

/** The media half of one guest image. */
export interface MediaGuest {
  readonly imports: WebAssembly.Imports
  detach(): void
  dispose(signaled?: boolean): void
}

const ABSENT_REGISTRY: MediaConnectionRegistry = {
  open: () => -ENODEV,
  get() {
    throw new ProcessError(EBADF, "No media connection exists without a media session")
  },
  close: () => -EBADF,
  dispose() {},
}

function terminalReasonOf(entry: GuestMediaConnection): number | undefined {
  return entry.commands.terminal()?.reason
}

function terminalErrnoOf(reason: number | undefined): number {
  return reason === GPU_TERMINAL.resource ? GPU_ERRNO.resource : GPU_ERRNO.terminal
}

function markControlFailed(control: Int32Array, reason: number): void {
  const errno = terminalErrno(reason)
  atomicsStore(control, OpenControl.reason, reason)
  for (;;) {
    const current = atomicsLoad(control, OpenControl.status)
    if (current < 0) break
    if (atomicsCompareExchange(control, OpenControl.status, current, errno) === current) break
  }
  atomicsNotify(control, OpenControl.status)
}

function terminateEntry(entry: GuestMediaConnection, candidate: number): number {
  const reason = entry.commands.terminate(candidate).reason
  entry.replies.terminate(reason)
  entry.uploadArena.mirrorTerminal(reason)
  entry.downloadArena.mirrorTerminal(reason)
  markControlFailed(entry.control, reason)
  return reason
}

function createMediaImports(context: {
  readonly registry: MediaConnectionRegistry
  readonly memory: () => WebAssembly.Memory
  readonly live: () => void
  readonly synchronize: (entry: GuestMediaConnection) => void
  readonly hooks?: MediaSignalHooks
  readonly isDispatchingSignal: () => boolean
  readonly clearDispatchingSignal: () => void
  readonly dispatchSignal: () => void
}): WebAssembly.ModuleImports {
  const {
    registry,
    memory,
    live,
    synchronize,
    hooks,
    isDispatchingSignal,
    clearDispatchingSignal,
    dispatchSignal,
  } = context
  const interruptPending = hooks?.interruptPending

  const appendLoop = (entry: GuestMediaConnection, writer: LogicalAppend): number => {
    let writerAcquired = false
    const cancelWriter = (): void => {
      if (!writerAcquired) return
      writerAcquired = false
      writer.cancel(GPU_TERMINAL.revoked)
      terminateEntry(entry, GPU_TERMINAL.revoked)
    }
    try {
      for (;;) {
        live()
        synchronize(entry)
        if (interruptPending && interruptPending()) {
          cancelWriter()
          dispatchSignal()
          return -EINTR
        }
        const seen = entry.commands.sequence()
        const result = writer.advance()
        if (result === "done") return 0
        if (result === RingResultKind.terminal) return terminalErrnoOf(terminalReasonOf(entry))
        if (result === RingResultKind.progress || result === RingResultKind.full)
          writerAcquired = true
        if (result !== RingResultKind.progress) entry.commands.wait(seen, WAIT_SLICE_MS, live)
      }
    } catch (error) {
      cancelWriter()
      throw error
    }
  }

  const append = (id: number, ptr: number, length: number): number => {
    const bytes = guestSpan(memory, ptr, length)
    const entry = registry.get(id)
    if (entry.closed || terminalReasonOf(entry)) return terminalErrnoOf(terminalReasonOf(entry))
    return appendLoop(entry, new LogicalAppend(entry.commands, bytes))
  }

  const completions = (
    id: number,
    ptr: number,
    length: number,
    ns: bigint,
    writtenPtr: number,
  ): number => {
    const destination = guestSpan(memory, ptr, length)
    const output = guestOutput(memory, writtenPtr, U32_BYTES)
    const entry = registry.get(id)
    if (
      atomicsCompareExchange(entry.reader, ReaderControl.lock, ReaderLock.free, ReaderLock.held) !==
      ReaderLock.free
    ) {
      return -EBUSY
    }
    let lockHeld = true
    const releaseLock = (): void => {
      if (!lockHeld) return
      lockHeld = false
      atomicsStore(entry.reader, ReaderControl.lock, ReaderLock.free)
    }
    try {
      return awaitReplies(
        entry,
        destination,
        output,
        ns,
        live,
        synchronize,
        releaseLock,
        interruptPending,
        dispatchSignal,
      )
    } finally {
      releaseLock()
    }
  }

  const arenaWrite = (id: number, slotPtr: number, srcPtr: number, length: number): number => {
    const slotOut = guestOutput(memory, slotPtr, MEDIA_ARENA_LAYOUT.handleBytes)
    const source = guestSpan(memory, srcPtr, length)
    const entry = registry.get(id)
    if (entry.closed || terminalReasonOf(entry)) return terminalErrnoOf(terminalReasonOf(entry))
    const written = entry.uploadArena.guestAllocateAndWrite(source, () => terminalReasonOf(entry))
    if (!written.ok) return written.errno
    dataViewSetUint32(slotOut, MEDIA_ARENA_LAYOUT.handleSlotOffset, written.handle.slotId, true)
    dataViewSetUint32(slotOut, MEDIA_ARENA_LAYOUT.handleGenOffset, written.handle.generation, true)
    dataViewSetUint32(slotOut, MEDIA_ARENA_LAYOUT.handleOffsetOffset, written.handle.offset, true)
    dataViewSetUint32(slotOut, MEDIA_ARENA_LAYOUT.handleLengthOffset, written.handle.length, true)
    return 0
  }

  const arenaRead = (id: number, handlePtr: number, dstPtr: number, length: number): number => {
    const handleBytes = guestSpan(memory, handlePtr, MEDIA_ARENA_LAYOUT.handleBytes)
    const destination = guestSpan(memory, dstPtr, length)
    const handleView = new DataViewConstructor(
      typedArrayBuffer(handleBytes),
      typedArrayByteOffset(handleBytes),
      MEDIA_ARENA_LAYOUT.handleBytes,
    )
    const handle = {
      slotId: dataViewGetUint32(handleView, MEDIA_ARENA_LAYOUT.handleSlotOffset, true),
      generation: dataViewGetUint32(handleView, MEDIA_ARENA_LAYOUT.handleGenOffset, true),
      offset: dataViewGetUint32(handleView, MEDIA_ARENA_LAYOUT.handleOffsetOffset, true),
      length: dataViewGetUint32(handleView, MEDIA_ARENA_LAYOUT.handleLengthOffset, true),
    }
    const entry = registry.get(id)
    if (entry.closed || terminalReasonOf(entry)) return terminalErrnoOf(terminalReasonOf(entry))
    return entry.downloadArena.guestReadDownload(
      handle,
      destination,
      () => terminalReasonOf(entry),
      (reason) => terminateEntry(entry, reason),
    )
  }

  const invoke = (operation: () => number): number => {
    live()
    try {
      return operation()
    } catch (error) {
      if (isDispatchingSignal()) {
        clearDispatchingSignal()
        throw error
      }
      rethrowStackExhaustion(error)
      live()
      if (error instanceof GpuResourceError) return GPU_ERRNO.resource
      return error instanceof ProcessError ? -error.errno : -EINVAL
    }
  }

  return {
    open: (flags: number, outPtr: number) => invoke(() => registry.open(flags, outPtr)),
    append: (id: number, ptr: number, length: number) => invoke(() => append(id, ptr, length)),
    completions: (id: number, ptr: number, length: number, ns: bigint, writtenPtr: number) =>
      invoke(() => completions(id, ptr, length, ns, writtenPtr)),
    arena_write: (id: number, slotPtr: number, srcPtr: number, length: number) =>
      invoke(() => arenaWrite(id, slotPtr, srcPtr, length)),
    arena_read: (id: number, handlePtr: number, dstPtr: number, length: number) =>
      invoke(() => arenaRead(id, handlePtr, dstPtr, length)),
    close: (id: number) => invoke(() => registry.close(id)),
  }
}

/** `runtime_media` imports for an image without a media grant (`open` returns `-ENODEV`). */
export function createAbsentMediaGuest(
  memory: () => WebAssembly.Memory,
  live: () => void,
): MediaGuest {
  const imports: WebAssembly.Imports = objectCreate(null)
  imports[MEDIA_IMPORT_MODULE] = createMediaImports({
    registry: ABSENT_REGISTRY,
    memory,
    live,
    synchronize() {},
    isDispatchingSignal: () => false,
    clearDispatchingSignal() {},
    dispatchSignal() {},
  })
  return { imports, detach() {}, dispose() {} }
}

/** Captures port hooks at bootstrap before any guest code executes. */
export function createMediaGuest(
  connection: MediaConnection,
  memory: () => WebAssembly.Memory,
  live: () => void,
  hooks?: MediaSignalHooks,
): MediaGuest {
  const port = connection.port
  const revocation = new Int32ArrayConstructor(
    connection.revocation,
    0,
    sharedArrayBufferByteLength(connection.revocation) / I32_BYTES,
  )
  const sendMethod = port.postMessage
  const closeMethod = port.close
  const send = (message: unknown) => reflectApply(sendMethod, port, [message])
  const synchronize = (entry: GuestMediaConnection): void => {
    if (!atomicsLoad(revocation, GrantRevocation.flag)) return
    terminateEntry(entry, GPU_TERMINAL.revoked)
  }

  const shared = connection.shared
  const entry: GuestMediaConnection = {
    control: new Int32ArrayConstructor(
      shared.control,
      0,
      sharedArrayBufferByteLength(shared.control) / I32_BYTES,
    ),
    reader: new Int32ArrayConstructor(
      shared.readerControl,
      0,
      sharedArrayBufferByteLength(shared.readerControl) / I32_BYTES,
    ),
    commands: new RecordRing(shared.commands, GPU_COMMAND_HEADER_BYTES),
    replies: new RecordRing(shared.replies, GPU_COMPLETION_HEADER_BYTES),
    uploadArena: new MediaArena(shared.uploadArena, MediaArenaRole.UPLOAD, false),
    downloadArena: new MediaArena(shared.downloadArena, MediaArenaRole.DOWNLOAD, false),
    closed: false,
  }

  const interruptPending = hooks?.interruptPending
  const signalDispatcher = hooks?.signalDispatcher
  let dispatchingSignal = false
  const dispatchSignal = (): void => {
    if (!signalDispatcher) return
    dispatchingSignal = true
    signalDispatcher()
    dispatchingSignal = false
  }

  const retireShared = (reason: number, ignoreSendError: boolean): void => {
    const previous = atomicsExchange(entry.control, OpenControl.claim, OpenClaim.closed)
    entry.closed = true
    terminateEntry(entry, reason)
    if (previous === OpenClaim.closed) return
    try {
      send({ __proto__: null, type: MediaMessageType.CLOSE, id: shared.id })
    } catch (error) {
      if (!ignoreSendError) throw error
    }
  }

  const contendingOpenErrno = (previous: number): number => {
    if (atomicsLoad(revocation, GrantRevocation.flag)) return MEDIA_ERRNO.pipe
    const status = atomicsLoad(entry.control, OpenControl.status)
    if (previous === OpenClaim.closed) return MEDIA_ERRNO.pipe
    if (previous === OpenClaim.failed) return status < 0 ? status : MEDIA_ERRNO.pipe
    if (status < 0) return status
    const reason = terminalReasonOf(entry)
    return reason !== undefined ? terminalErrnoOf(reason) : -EMFILE
  }

  const registry: MediaConnectionRegistry = {
    open(flags: number, outPtr: number): number {
      const output = guestOutput(memory, outPtr, U32_BYTES)
      if (flags !== 0) return MEDIA_ERRNO.invalid
      if (atomicsLoad(revocation, GrantRevocation.flag)) {
        synchronize(entry)
        return MEDIA_ERRNO.pipe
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
      try {
        const openMsg: MediaOpen = {
          __proto__: null,
          type: MediaMessageType.OPEN,
          id: shared.id,
        } as MediaOpen
        send(openMsg)
      } catch (error) {
        rethrowStackExhaustion(error)
        terminateEntry(entry, GPU_TERMINAL.service)
        atomicsCompareExchange(
          entry.control,
          OpenControl.claim,
          OpenClaim.opening,
          OpenClaim.failed,
        )
        return atomicsLoad(entry.control, OpenControl.status)
      }
      while (atomicsLoad(entry.control, OpenControl.status) === OpenStatus.pending) {
        live()
        synchronize(entry)
        if (interruptPending && interruptPending()) {
          // Post CANCEL_OPEN before invoking signalDispatcher (which may siglongjmp).
          try {
            send({ __proto__: null, type: MediaMessageType.CANCEL_OPEN, id: shared.id })
          } catch {
            /* Best-effort cancel notification before signal dispatch. */
          }
          dispatchSignal()
          return -EINTR
        }
        atomicsWait(entry.control, OpenControl.status, OpenStatus.pending, WAIT_SLICE_MS)
      }
      live()
      const status = atomicsLoad(entry.control, OpenControl.status)
      if (status < 0) {
        atomicsCompareExchange(
          entry.control,
          OpenControl.claim,
          OpenClaim.opening,
          OpenClaim.failed,
        )
        return status
      }
      atomicsCompareExchange(entry.control, OpenControl.claim, OpenClaim.opening, OpenClaim.open)
      dataViewSetUint32(output, 0, shared.id, true)
      return 0
    },

    get(id: number): GuestMediaConnection {
      if (id !== shared.id) throw new ProcessError(EBADF, "Unknown media connection")
      const claim = atomicsLoad(entry.control, OpenControl.claim)
      if (claim === OpenClaim.unopened || claim === OpenClaim.failed) {
        throw new ProcessError(EBADF, "Unknown media connection")
      }
      if (
        claim === OpenClaim.opening &&
        atomicsLoad(entry.control, OpenControl.status) === OpenStatus.pending
      ) {
        throw new ProcessError(EBADF, "Unknown media connection")
      }
      synchronize(entry)
      return entry
    },

    close(id: number, terminalReason: number = GPU_TERMINAL.closed): number {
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
    },

    dispose(reason: number): void {
      const claim = atomicsLoad(entry.control, OpenControl.claim)
      if (claim === OpenClaim.open || claim === OpenClaim.opening) retireShared(reason, true)
    },
  }

  const imports: WebAssembly.Imports = objectCreate(null)
  imports[MEDIA_IMPORT_MODULE] = createMediaImports({
    registry,
    memory,
    live,
    synchronize,
    hooks,
    isDispatchingSignal: () => dispatchingSignal,
    clearDispatchingSignal: () => {
      dispatchingSignal = false
    },
    dispatchSignal,
  })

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

function awaitReplies(
  entry: GuestMediaConnection,
  destination: Uint8Array,
  output: DataView,
  ns: bigint,
  live: () => void,
  synchronize: (entry: GuestMediaConnection) => void,
  releaseLock: () => void,
  interruptPending: (() => boolean) | undefined,
  dispatchSignal: () => void,
): number {
  const deadline = ns < 0n ? Infinity : performanceNow() + NumberConstructor(ns) / 1e6
  for (;;) {
    live()
    synchronize(entry)
    if (interruptPending && interruptPending()) {
      releaseLock()
      dispatchSignal()
      return -EINTR
    }
    const seen = entry.replies.sequence()
    const result = drainReplyBatch(entry.replies, destination)
    if (result !== 0) {
      if (result > 0) dataViewSetUint32(output, 0, result, true)
      return result > 0 ? 0 : result
    }
    const remaining = deadline - performanceNow()
    if (remaining <= 0) {
      dataViewSetUint32(output, 0, 0, true)
      return 0
    }
    entry.replies.wait(seen, mathMin(WAIT_SLICE_MS, remaining), live)
  }
}

function drainReplyBatch(replies: RecordRing, destination: Uint8Array): number {
  const totalCap = typedArrayLength(destination)
  const baseBuffer = typedArrayBuffer(destination)
  const baseOffset = typedArrayByteOffset(destination)
  let consumed = 0
  for (;;) {
    const remaining = totalCap - consumed
    if (remaining <= 0) return consumed > 0 ? consumed : -ENOBUFS
    const slice = new Uint8ArrayConstructor(baseBuffer, baseOffset + consumed, remaining)
    const next = replies.readInto(slice)
    if (next.kind === RingResultKind.record) {
      consumed += next.bytes
      continue
    }
    if (consumed > 0) return consumed
    if (next.kind === RingResultKind.short) return -ENOBUFS
    if (next.kind === RingResultKind.terminal) return terminalErrno(next.reason)
    return 0
  }
}
