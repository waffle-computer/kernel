import {
  EAGAIN,
  EBADF,
  EFAULT,
  EINTR,
  EIO,
  EINVAL,
  EMFILE,
  ENOSYS,
  ENOTCAPABLE,
} from "../../core/control/errno.js"
import { rethrowStackExhaustion } from "../../core/control/stack-exhaustion.js"
import { markSlotRelayedEndpoint } from "../../core/descriptor-adopt.js"
import {
  OpenDescription,
  type DescriptorTable,
  type Readiness,
  type Stream,
} from "../../core/descriptors.js"
import { FDFLAG_NONBLOCK } from "../../core/fd-flags.js"
import type {
  EventFdFileSystem,
  FileHandle,
  FileSystem,
  TimerfdSpecResult,
} from "../../core/filesystem.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { RIGHT_FD_FDSTAT_SET_FLAGS, RIGHT_FD_READ, RIGHT_FD_WRITE } from "../../core/rights.js"
import { SlotKind } from "../../core/slot-kind.js"
import { isOpenedDescriptor } from "../../core/wasi/descriptor-call.js"
import { statusFlags } from "../../core/wasi/status-flags.js"
import {
  EVENT_FD_WASI_RIGHTS,
  EVENTFD_UINT64_MAX,
  EVENTFD_VALUE_BYTES,
  EpollWaitPollFlag,
  EventfdFlag,
  SignalfdFlag,
  SignalfdSiginfoLayout,
  TIMERFD_VALUE_BYTES,
  TimerfdCreateFlag,
} from "../../core/wasi/event-fd-constants.js"
import { PollEvent } from "../../core/wasi/poll-event.js"
import {
  WaitLoopStatus,
  WaitProbeKind,
  WaitWordKind,
  isSharedSingleInt32,
  runUnifiedWaitLoop,
  type SelectedWaitWord,
} from "../../core/wasi/wait-loop.js"
import { type ControlCells } from "../control.js"
import {
  DataViewConstructor,
  RangeErrorConstructor,
  Uint8ArrayConstructor,
  dataViewGetBigInt64,
  dataViewGetBigUint64,
  dataViewGetInt32,
  dataViewSetBigInt64,
  dataViewSetBigUint64,
  dataViewSetInt32,
  isInstance,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArrayCopy,
} from "../intrinsics.ts"
import { claimSignalfdLocal } from "../owner/signals.js"
import {
  SignalClaim,
  claimedSignalPending,
  waitablePendingSignalBits,
  type SignalView,
} from "../signals.js"

const ITIMERSPEC_BYTES = 32
const SIGSET_BYTES = 8

const EventStreamKind = {
  EVENTFD: "eventfd",
  TIMERFD: "timerfd",
  SIGNALFD: "signalfd",
  EPOLL: "epoll",
} as const
type EventStreamKind = (typeof EventStreamKind)[keyof typeof EventStreamKind]

const EVENT_STREAM_TAG = Symbol("waffle.eventStreamKind")

interface TaggedEventStream extends Stream {
  readonly [EVENT_STREAM_TAG]: EventStreamKind
  readonly kernelHandle: FileHandle
}

export interface EventStreamHost {
  readonly fs: FileSystem
  readonly descriptors: DescriptorTable
  readonly claimSignalfd?: (ofdId: bigint, maxRecords: number) => Uint8Array
  readonly signalView: SignalView
  readonly signalClaim: SignalClaim
  readonly wake?: Int32Array
  readonly park?: Int32Array
  readonly wait?: (milliseconds: number, word: ControlCells, expected: number) => void
  readonly checkFatal?: () => void
  readonly parkIfStopped?: () => void
  readonly checkActive?: () => void
  readonly inChildMode: () => boolean
}

export interface EventAbiHost extends EventStreamHost {
  readonly view: (ptr: number, length: number) => DataView
}

function totalChunkBytes(chunks: readonly Uint8Array[]): number {
  let total = 0
  for (let i = 0; i < chunks.length; i++) total += typedArrayByteLength(chunks[i]!)
  return total
}

function transferChunkBytes(
  chunks: readonly Uint8Array[],
  buffer: Uint8Array,
  intoChunks: boolean,
): number {
  let offset = 0
  const limit = typedArrayByteLength(buffer)
  for (let i = 0; i < chunks.length && offset < limit; i++) {
    const chunk = chunks[i]!
    const take = Math.min(typedArrayByteLength(chunk), limit - offset)
    if (take <= 0) continue
    if (intoChunks) typedArrayCopy(chunk, 0, buffer, offset, offset + take)
    else typedArrayCopy(buffer, offset, chunk, 0, take)
    offset += take
  }
  return offset
}

function scatterBytes(chunks: readonly Uint8Array[], source: Uint8Array): number {
  return transferChunkBytes(chunks, source, true)
}

function writeU64ToChunks(chunks: readonly Uint8Array[], value: bigint): number {
  const scratch = new Uint8ArrayConstructor(EVENTFD_VALUE_BYTES)
  dataViewSetBigUint64(new DataViewConstructor(typedArrayBuffer(scratch)), 0, value, true)
  return scatterBytes(chunks, scratch)
}

function readU64FromChunks(chunks: readonly Uint8Array[]): bigint {
  const scratch = new Uint8ArrayConstructor(EVENTFD_VALUE_BYTES)
  transferChunkBytes(chunks, scratch, false)
  return dataViewGetBigUint64(new DataViewConstructor(typedArrayBuffer(scratch)), 0, true)
}

function isHandleNonBlock(fs: FileSystem, handle: FileHandle): boolean {
  const flags = statusFlags(fs, handle) ?? 0
  return (flags & FDFLAG_NONBLOCK) !== 0
}

function readinessErrorFromMask(mask: number): number | undefined {
  if ((mask & PollEvent.POLLNVAL) !== 0) return EBADF
  if ((mask & PollEvent.POLLERR) !== 0) return EIO
  return undefined
}

function readinessFromMask(mask: number): Readiness {
  const err = readinessErrorFromMask(mask)
  return {
    readable: (mask & PollEvent.POLLIN) !== 0,
    writable: (mask & PollEvent.POLLOUT) !== 0,
    hangup: (mask & PollEvent.POLLHUP) !== 0,
    ...(err !== undefined ? { error: err } : {}),
    poll: mask,
  }
}

export function selectEventWaitWord(host: EventStreamHost): SelectedWaitWord {
  if (isSharedSingleInt32(host.park)) {
    return { kind: WaitWordKind.PARK, word: host.park }
  }
  if (isSharedSingleInt32(host.wake)) {
    return { kind: WaitWordKind.DIRECTORY, word: host.wake }
  }
  return {
    kind: WaitWordKind.LEGACY,
    word: host.signalView.physicalInterrupt,
    mixedSources: true,
  }
}

/**
 * Run `wait` on the open description `handle` names now. A thread that replaces the descriptor
 * during the wait does not move the wait to the replacement, as Linux holds the file for the call.
 */
export function holdEventDescription<T>(
  events: EventFdFileSystem,
  handle: FileHandle,
  right: bigint,
  wait: () => T,
): T {
  return events.withBlockingOp ? events.withBlockingOp(handle, right, wait) : wait()
}

function runEventBlockingWait<T>(
  host: EventStreamHost,
  events: EventFdFileSystem,
  kernelHandle: FileHandle,
  right: bigint,
  attempt: (watchToken: number, markEnrolled: () => void) => T | null,
  hasParkLocalPending?: () => boolean,
): { readonly interrupted: true } | { readonly interrupted: false; readonly value: T } {
  const runWait = ():
    | { readonly interrupted: true }
    | { readonly interrupted: false; readonly value: T } => {
    const watchToken = events.nextWaitToken()
    let enrolled = false
    let disarmWatchKick: (() => void) | undefined
    const markEnrolled = () => {
      enrolled = true
    }
    const outcome = runUnifiedWaitLoop<T>({
      selectWord: () => selectEventWaitWord(host),
      armWatchKick: () => {
        disarmWatchKick = events.armWatchKick()
      },
      eventNotifyWord: () => events.eventNotifyWord(),
      hasParkLocalPending,
      checkFatal: host.checkFatal ?? host.checkActive,
      parkIfStopped: host.parkIfStopped,
      isInterrupted: () => claimedSignalPending(host.signalClaim, host.signalView.signals),
      probe: () => {
        const value = attempt(watchToken, markEnrolled)
        if (value !== null) return { kind: WaitProbeKind.READY, value }
        enrolled = true
        return { kind: WaitProbeKind.PENDING, waitMs: Infinity, hasUnregisteredAdapter: false }
      },
      wait: host.wait ? (word, expected, ms) => host.wait!(ms, word, expected) : undefined,
      cleanup: () => {
        disarmWatchKick?.()
        disarmWatchKick = undefined
        if (enrolled) events.eventFdUnwatch(watchToken)
      },
    })
    if (outcome.status === WaitLoopStatus.INTERRUPTED) return { interrupted: true }
    if (outcome.status === WaitLoopStatus.READY) {
      return { interrupted: false, value: outcome.value }
    }
    return { interrupted: true }
  }
  return holdEventDescription(events, kernelHandle, right, runWait)
}

function makePollRegisterWake(
  events: EventFdFileSystem,
  getToken: () => number,
  setToken: (token: number) => void,
): () => () => void {
  return () => {
    const prev = getToken()
    const token = events.nextWaitToken()
    setToken(token)
    return () => {
      if (getToken() === token) setToken(prev)
      events.eventFdUnwatch(token)
    }
  }
}

function pollEventStreamReadiness(
  getHost: () => EventStreamHost,
  kernelHandle: FileHandle,
  getToken: () => number,
  callerFlags = 0,
): Readiness {
  const events = getHost().fs.events
  if (!events) return { readable: false, writable: false, hangup: false, error: ENOSYS }
  const polled = events.eventFdPoll(kernelHandle, getToken(), callerFlags)
  if (polled.errno !== 0) {
    return { readable: false, writable: false, hangup: false, error: polled.errno }
  }
  return readinessFromMask(polled.events)
}

function registerEventStreamWake(
  getHost: () => EventStreamHost,
  getToken: () => number,
  setToken: (token: number) => void,
): (() => void) | undefined {
  const events = getHost().fs.events
  if (!events) return undefined
  return makePollRegisterWake(events, getToken, setToken)()
}

function createEventfdStream(
  getHost: () => EventStreamHost,
  kernelHandle: FileHandle,
): TaggedEventStream {
  let activePollToken = 0

  const tryRead = (chunks: readonly Uint8Array[]): number => {
    if (totalChunkBytes(chunks) < EVENTFD_VALUE_BYTES) return -EINVAL
    const events = getHost().fs.events
    if (!events) return -ENOSYS
    const res = events.eventfdRead(kernelHandle, 0)
    if (res.errno !== 0) return -res.errno
    return writeU64ToChunks(chunks, res.value)
  }

  const tryWrite = (chunks: readonly Uint8Array[]): number => {
    if (totalChunkBytes(chunks) !== EVENTFD_VALUE_BYTES) return -EINVAL
    const value = readU64FromChunks(chunks)
    if (value === EVENTFD_UINT64_MAX) return -EINVAL
    const events = getHost().fs.events
    if (!events) return -ENOSYS
    const errno = events.eventfdWrite(kernelHandle, value, 0)
    return errno === 0 ? EVENTFD_VALUE_BYTES : -errno
  }

  return markSlotRelayedEndpoint({
    [EVENT_STREAM_TAG]: EventStreamKind.EVENTFD,
    kind: NodeKinds.DEVICE,
    kernelHandle,
    withHandle: (nextHandle) => createEventfdStream(getHost, nextHandle),
    tryRead,
    tryWrite,
    read(chunks) {
      if (totalChunkBytes(chunks) < EVENTFD_VALUE_BYTES) return -EINVAL
      const host = getHost()
      const events = host.fs.events
      if (!events) return -ENOSYS
      if (isHandleNonBlock(host.fs, kernelHandle)) return tryRead(chunks)
      const waited = runEventBlockingWait(
        host,
        events,
        kernelHandle,
        RIGHT_FD_READ,
        (watchToken) => {
          const res = events.eventfdRead(kernelHandle, watchToken)
          if (res.errno === EAGAIN) return null
          return res
        },
      )
      if (waited.interrupted) return -EINTR
      if (waited.value.errno !== 0) return -waited.value.errno
      return writeU64ToChunks(chunks, waited.value.value)
    },
    write(chunks) {
      if (totalChunkBytes(chunks) !== EVENTFD_VALUE_BYTES) return -EINVAL
      const value = readU64FromChunks(chunks)
      if (value === EVENTFD_UINT64_MAX) return -EINVAL
      const host = getHost()
      const events = host.fs.events
      if (!events) return -ENOSYS
      if (isHandleNonBlock(host.fs, kernelHandle)) return tryWrite(chunks)
      const waited = runEventBlockingWait(
        host,
        events,
        kernelHandle,
        RIGHT_FD_WRITE,
        (watchToken) => {
          const errno = events.eventfdWrite(kernelHandle, value, watchToken)
          return errno === EAGAIN ? null : errno
        },
      )
      if (waited.interrupted) return -EINTR
      return waited.value === 0 ? EVENTFD_VALUE_BYTES : -waited.value
    },
    readiness: () => pollEventStreamReadiness(getHost, kernelHandle, () => activePollToken),
    registerWake: () =>
      registerEventStreamWake(
        getHost,
        () => activePollToken,
        (token) => {
          activePollToken = token
        },
      ),
  })
}

function createTimerfdStream(
  getHost: () => EventStreamHost,
  kernelHandle: FileHandle,
): TaggedEventStream {
  let activePollToken = 0

  const tryRead = (chunks: readonly Uint8Array[]): number => {
    if (totalChunkBytes(chunks) < TIMERFD_VALUE_BYTES) return -EINVAL
    const events = getHost().fs.events
    if (!events) return -ENOSYS
    const res = events.timerfdRead(kernelHandle, 0)
    if (res.errno !== 0) return -res.errno
    return writeU64ToChunks(chunks, res.value)
  }

  return markSlotRelayedEndpoint({
    [EVENT_STREAM_TAG]: EventStreamKind.TIMERFD,
    kind: NodeKinds.DEVICE,
    kernelHandle,
    withHandle: (nextHandle) => createTimerfdStream(getHost, nextHandle),
    tryRead,
    tryWrite: () => -EINVAL,
    read(chunks) {
      if (totalChunkBytes(chunks) < TIMERFD_VALUE_BYTES) return -EINVAL
      const host = getHost()
      const events = host.fs.events
      if (!events) return -ENOSYS
      if (isHandleNonBlock(host.fs, kernelHandle)) return tryRead(chunks)
      const waited = runEventBlockingWait(
        host,
        events,
        kernelHandle,
        RIGHT_FD_READ,
        (watchToken) => {
          const res = events.timerfdRead(kernelHandle, watchToken)
          if (res.errno === EAGAIN) return null
          return res
        },
      )
      if (waited.interrupted) return -EINTR
      if (waited.value.errno !== 0) return -waited.value.errno
      return writeU64ToChunks(chunks, waited.value.value)
    },
    write: () => -EINVAL,
    readiness: () => pollEventStreamReadiness(getHost, kernelHandle, () => activePollToken),
    registerWake: () =>
      registerEventStreamWake(
        getHost,
        () => activePollToken,
        (token) => {
          activePollToken = token
        },
      ),
  })
}

function claimSignalfdBytes(
  host: EventStreamHost,
  ofdId: bigint,
  mask: bigint,
  maxRecords: number,
): Uint8Array {
  if (host.signalClaim !== SignalClaim.MAIN || maxRecords <= 0) {
    return new Uint8ArrayConstructor(0)
  }
  if (!host.inChildMode() && host.claimSignalfd) {
    return host.claimSignalfd(ofdId, maxRecords)
  }
  return claimSignalfdLocal(host.signalView.signals, mask, maxRecords)
}

function createSignalfdStream(
  getHost: () => EventStreamHost,
  kernelHandle: FileHandle,
): TaggedEventStream {
  let activePollToken = 0
  let lastMask = 0n

  const claimOnce = (
    host: EventStreamHost,
    events: EventFdFileSystem,
    maxRecords: number,
    watchToken: number,
  ): { readonly errno: number; readonly bytes?: Uint8Array } => {
    const info = events.signalfdInfo(kernelHandle, watchToken)
    if (info.errno !== 0) return { errno: info.errno }
    lastMask = info.mask
    const bytes = claimSignalfdBytes(host, info.ofdId, info.mask, maxRecords)
    if (typedArrayByteLength(bytes) === 0) return { errno: EAGAIN }
    return { errno: 0, bytes }
  }

  const hasLocalPending = (): boolean => {
    const host = getHost()
    if (host.signalClaim !== SignalClaim.MAIN) return false
    if (lastMask === 0n) return false
    return (waitablePendingSignalBits(host.signalView.signals.signalState) & lastMask) !== 0n
  }

  const tryRead = (chunks: readonly Uint8Array[]): number => {
    const maxRecords = Math.floor(totalChunkBytes(chunks) / SignalfdSiginfoLayout.BYTES)
    if (maxRecords < 1) return -EINVAL
    const host = getHost()
    const events = host.fs.events
    if (!events) return -ENOSYS
    const res = claimOnce(host, events, maxRecords, 0)
    if (res.errno !== 0) return -res.errno
    return scatterBytes(chunks, res.bytes!)
  }

  return markSlotRelayedEndpoint({
    [EVENT_STREAM_TAG]: EventStreamKind.SIGNALFD,
    kind: NodeKinds.DEVICE,
    kernelHandle,
    withHandle: (nextHandle) => createSignalfdStream(getHost, nextHandle),
    tryRead,
    tryWrite: () => -EINVAL,
    hasLocalPending,
    read(chunks) {
      const maxRecords = Math.floor(totalChunkBytes(chunks) / SignalfdSiginfoLayout.BYTES)
      if (maxRecords < 1) return -EINVAL
      const host = getHost()
      const events = host.fs.events
      if (!events) return -ENOSYS
      if (isHandleNonBlock(host.fs, kernelHandle)) return tryRead(chunks)
      const waited = runEventBlockingWait(
        host,
        events,
        kernelHandle,
        RIGHT_FD_READ,
        (watchToken, markEnrolled) => {
          // `signalfdInfo` enrolls `watchToken` before claim; mark before the RPC so immediate
          // success and thrown exceptions still release the token in `finally`.
          markEnrolled()
          const res = claimOnce(host, events, maxRecords, watchToken)
          return res.errno === EAGAIN ? null : res
        },
        hasLocalPending,
      )
      if (waited.interrupted) return -EINTR
      if (waited.value.errno !== 0) return -waited.value.errno
      return scatterBytes(chunks, waited.value.bytes!)
    },
    write: () => -EINVAL,
    readiness() {
      const host = getHost()
      const events = host.fs.events
      if (!events) return { readable: false, writable: false, hangup: false, error: ENOSYS }
      let polled = events.eventFdPoll(kernelHandle, activePollToken)
      for (;;) {
        if (polled.errno !== 0) {
          return { readable: false, writable: false, hangup: false, error: polled.errno }
        }
        lastMask = polled.mask ?? 0n
        if (host.signalClaim !== SignalClaim.MAIN) {
          return signalfdReadinessResult(false)
        }
        const readable =
          lastMask !== 0n &&
          (waitablePendingSignalBits(host.signalView.signals.signalState) & lastMask) !== 0n
        // Revalidate the committed mask epoch for BOTH outcomes (including an empty mask) so a
        // stale mask snapshot can produce neither a false positive nor a false negative.
        if (polled.maskEpoch === undefined) {
          return signalfdReadinessResult(readable)
        }
        const confirm = events.eventFdPoll(kernelHandle, activePollToken)
        if (confirm.errno !== 0) {
          return { readable: false, writable: false, hangup: false, error: confirm.errno }
        }
        if (confirm.maskEpoch === polled.maskEpoch) {
          return signalfdReadinessResult(readable)
        }
        polled = confirm
      }
    },
    registerWake() {
      const events = getHost().fs.events
      if (!events) return undefined
      return makePollRegisterWake(
        events,
        () => activePollToken,
        (token) => {
          activePollToken = token
        },
      )()
    },
  })
}

function signalfdReadinessResult(readable: boolean): Readiness {
  return {
    readable,
    writable: false,
    hangup: false,
    poll: readable ? PollEvent.POLLIN : 0,
  }
}

export function createEpollStream(
  getHost: () => EventStreamHost,
  kernelHandle: FileHandle,
): TaggedEventStream {
  let activePollToken = 0

  return markSlotRelayedEndpoint({
    [EVENT_STREAM_TAG]: EventStreamKind.EPOLL,
    kind: NodeKinds.DEVICE,
    kernelHandle,
    withHandle: (nextHandle) => createEpollStream(getHost, nextHandle),
    tryRead: () => -EINVAL,
    tryWrite: () => -EINVAL,
    read: () => -EINVAL,
    write: () => -EINVAL,
    readiness: () => {
      const host = getHost()
      const callerFlags =
        host.signalClaim !== SignalClaim.MAIN ? EpollWaitPollFlag.SECONDARY_CALLER : 0
      return pollEventStreamReadiness(getHost, kernelHandle, () => activePollToken, callerFlags)
    },
    registerWake: () =>
      registerEventStreamWake(
        getHost,
        () => activePollToken,
        (token) => {
          activePollToken = token
        },
      ),
  })
}

export function isEpollStream(resource: unknown): boolean {
  return isTaggedEventStream(resource, EventStreamKind.EPOLL)
}

function isTaggedEventStream(
  resource: unknown,
  expectedKind: EventStreamKind,
): resource is TaggedEventStream {
  return (
    resource !== null &&
    typeof resource === "object" &&
    (resource as Partial<TaggedEventStream>)[EVENT_STREAM_TAG] === expectedKind
  )
}

export function installCreatedEventStream(
  host: EventStreamHost,
  handle: FileHandle,
  stream: TaggedEventStream,
  cloexec: boolean,
): number {
  const desc = new OpenDescription(stream, () => {
    host.fs.release(handle)
  })
  try {
    return host.descriptors.add(desc, {
      rightsBase: EVENT_FD_WASI_RIGHTS,
      rightsInheriting: 0n,
      cloexec,
    })
  } catch (error) {
    rethrowStackExhaustion(error)
    host.fs.release(handle)
    return isInstance(error, RangeErrorConstructor) ? -EMFILE : -EBADF
  }
}

/** Register materializers for `SlotKind.{EVENTFD, TIMERFD, SIGNALFD, EPOLL}` on `descriptors`. */
export function installEventFdMaterializers(
  descriptors: DescriptorTable,
  getHost: () => EventStreamHost,
): void {
  descriptors.setSlotMaterializer(SlotKind.EVENTFD, (slot) =>
    createEventfdStream(getHost, slot.binding.handle),
  )
  descriptors.setSlotMaterializer(SlotKind.TIMERFD, (slot) =>
    createTimerfdStream(getHost, slot.binding.handle),
  )
  descriptors.setSlotMaterializer(SlotKind.SIGNALFD, (slot) =>
    createSignalfdStream(getHost, slot.binding.handle),
  )
  descriptors.setSlotMaterializer(SlotKind.EPOLL, (slot) =>
    createEpollStream(getHost, slot.binding.handle),
  )
}

export function runEventfd(getHost: () => EventAbiHost, initval: number, flags: number): number {
  const host = getHost()
  const events = host.fs.events
  if (!events) return -ENOSYS
  const created = events.eventfdCreate(initval >>> 0, flags | 0)
  if (typeof created === "number") return -created
  return installCreatedEventStream(
    host,
    created.handle,
    createEventfdStream(getHost, created.handle),
    (flags & EventfdFlag.CLOEXEC) !== 0,
  )
}

export function runTimerfdCreate(
  getHost: () => EventAbiHost,
  clockId: number,
  flags: number,
): number {
  const host = getHost()
  const events = host.fs.events
  if (!events) return -ENOSYS
  const created = events.timerfdCreate(clockId | 0, flags | 0)
  if (typeof created === "number") return -created
  return installCreatedEventStream(
    host,
    created.handle,
    createTimerfdStream(getHost, created.handle),
    (flags & TimerfdCreateFlag.CLOEXEC) !== 0,
  )
}

/** Run `request` on the event stream of `kind` at `fd`. Returns its result or a negative errno. */
function withEventStream(
  host: EventAbiHost,
  fd: number,
  kind: EventStreamKind,
  right: bigint,
  request: (kernelHandle: FileHandle) => number,
): number {
  return host.descriptors.withReplacements(fd >>> 0, (entry) => {
    if (!isOpenedDescriptor(entry)) return -EBADF
    if (!isTaggedEventStream(entry.resource, kind)) return -EINVAL
    if ((entry.rightsBase & right) === 0n) return -ENOTCAPABLE
    return request(entry.resource.kernelHandle)
  })
}

function writeItimerspec(host: EventAbiHost, ptr: number, spec: TimerfdSpecResult): void {
  const outView = host.view(ptr, ITIMERSPEC_BYTES)
  dataViewSetBigInt64(outView, 0, spec.intervalSec, true)
  dataViewSetInt32(outView, 8, spec.intervalNsec | 0, true)
  dataViewSetInt32(outView, 12, 0, true)
  dataViewSetBigInt64(outView, 16, spec.valueSec, true)
  dataViewSetInt32(outView, 24, spec.valueNsec | 0, true)
  dataViewSetInt32(outView, 28, 0, true)
}

export function runTimerfdSettime(
  getHost: () => EventAbiHost,
  fd: number,
  flags: number,
  newPtr: number,
  oldPtr: number,
): number {
  const host = getHost()
  const events = host.fs.events
  if (!events) return -ENOSYS
  if (newPtr >>> 0 === 0) return -EFAULT
  const newView = host.view(newPtr, ITIMERSPEC_BYTES)
  if (oldPtr >>> 0 !== 0) host.view(oldPtr, ITIMERSPEC_BYTES)
  const intervalSec = dataViewGetBigInt64(newView, 0, true)
  const intervalNsec = dataViewGetInt32(newView, 8, true)
  const valueSec = dataViewGetBigInt64(newView, 16, true)
  const valueNsec = dataViewGetInt32(newView, 24, true)
  return withEventStream(
    host,
    fd,
    EventStreamKind.TIMERFD,
    RIGHT_FD_FDSTAT_SET_FLAGS,
    (kernelHandle) => {
      const res = events.timerfdSettime(
        kernelHandle,
        flags | 0,
        intervalSec,
        intervalNsec,
        valueSec,
        valueNsec,
      )
      if (res.errno !== 0) return -res.errno
      if (oldPtr >>> 0 !== 0) writeItimerspec(host, oldPtr, res)
      return 0
    },
  )
}

export function runTimerfdGettime(
  getHost: () => EventAbiHost,
  fd: number,
  currPtr: number,
): number {
  const host = getHost()
  const events = host.fs.events
  if (!events) return -ENOSYS
  if (currPtr >>> 0 === 0) return -EFAULT
  host.view(currPtr, ITIMERSPEC_BYTES)
  return withEventStream(host, fd, EventStreamKind.TIMERFD, RIGHT_FD_READ, (kernelHandle) => {
    const res = events.timerfdGettime(kernelHandle)
    if (res.errno !== 0) return -res.errno
    writeItimerspec(host, currPtr, res)
    return 0
  })
}

export function runSignalfd(
  getHost: () => EventAbiHost,
  fd: number,
  maskPtr: number,
  flags: number,
): number {
  const host = getHost()
  const events = host.fs.events
  if (!events) return -ENOSYS
  if (maskPtr >>> 0 === 0) return -EFAULT
  const maskView = host.view(maskPtr, SIGSET_BYTES)
  if ((flags & ~(SignalfdFlag.CLOEXEC | SignalfdFlag.NONBLOCK)) !== 0) return -EINVAL
  const mask = dataViewGetBigUint64(maskView, 0, true)
  if (fd === -1) {
    const created = events.signalfdOpen(undefined, mask, flags | 0)
    if (typeof created === "number") return -created
    if (!("handle" in created)) return -EINVAL
    return installCreatedEventStream(
      host,
      created.handle,
      createSignalfdStream(getHost, created.handle),
      (flags & SignalfdFlag.CLOEXEC) !== 0,
    )
  }
  if (fd < 0) return -EBADF
  return withEventStream(
    host,
    fd,
    EventStreamKind.SIGNALFD,
    RIGHT_FD_FDSTAT_SET_FLAGS,
    (kernelHandle) => {
      const updated = events.signalfdOpen(kernelHandle, mask, flags | 0)
      return typeof updated === "number" ? -updated : fd
    },
  )
}
