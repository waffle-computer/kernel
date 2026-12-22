import type { SleepDeadline } from "./sleep-deadline.js"
import {
  arrayAppend,
  MapConstructor,
  mapHas,
  mapSet,
  typedArrayBuffer,
  typedArrayByteOffset,
  rethrowStackExhaustion,
} from "../../proc/intrinsics/core.js"
import { openedDescriptor, withDescriptor } from "./descriptor-call.js"
import { SeekWhence } from "../seek-whence.js"
import { type ControlCells, controlLoad } from "../control/cells.js"
import { hostWaitMs } from "../control/wait-timeout.js"
import {
  RestartClass,
  RestartError,
  runInterruptibleImport,
  signalsEndDownload,
  type InterruptibleImportOptions,
} from "../control/signal-restart.js"
import { PollEvent } from "./poll-event.js"
import {
  isSharedSingleInt32,
  PollWakeTracker,
  runUnifiedWaitLoop,
  sameSharedWord,
  streamReportsLocalPending,
  WaitLoopStatus,
  WaitProbeKind,
  WaitWordKind,
  type SelectedWaitWord,
} from "./wait-loop.js"
import { EOVERFLOW } from "../control/errno.js"
import { type Descriptor, type Readiness, type Resource, type Stream } from "../descriptors.js"
import { isStream } from "../descriptor-binding.js"
import { type FileHandle, type FileSystem, type LockWaitControl } from "../filesystem.js"
import {
  F_GETLK,
  F_OFD_GETLK,
  F_OFD_SETLK,
  F_OFD_SETLKW,
  F_RDLCK,
  F_SETLKW,
  F_UNLCK,
  F_WRLCK,
  LOCK_EX,
  LOCK_NB,
  LOCK_SH,
  LOCK_UN,
  LOCK_CONFLICT_BYTES,
  LOCK_CONFLICT_LENGTH,
  LOCK_CONFLICT_PID,
  LOCK_CONFLICT_START,
  LOCK_CONFLICT_TYPE,
  LOCK_WHENCE_CURRENT,
  LOCK_WHENCE_END,
  LOCK_WHENCE_SET,
  LockRangeFault,
  resolveLockRange,
} from "./lock-commands.js"
import { GuestWatchReadKind, GuestWatchTable } from "./guest-watch.js"
import { markResourceOfdLocked, resourceOfdId } from "../open-file.js"
import {
  RIGHT_FD_READ,
  RIGHT_FD_READDIR,
  RIGHT_FD_WRITE,
  RIGHT_POLL_FD_READWRITE,
} from "../rights.js"
import { pollErrorState, pollEventFlags, pollState, pollStateReports } from "./poll-state.js"
import {
  EBADF,
  EFAULT,
  EINTR,
  EINVAL,
  ENOBUFS,
  ENOLCK,
  ENOSYS,
  ENOTCAPABLE,
  ENOTSUP,
  EVENTTYPE_CLOCK,
  EVENTTYPE_FD_RDHUP,
  EVENTTYPE_FD_READ,
  EVENTTYPE_FD_STATE,
  EVENTTYPE_FD_WRITE,
  isSupportedClock,
  nowNs,
  pollHangup,
  pollMemoryError,
  SUBCLOCK_ABSTIME,
  SUCCESS,
  type SupportedClock,
  type WasiOptions,
  type WasiState,
} from "./constants.js"
import { NodeKinds } from "../node-kinds.js"
import {
  EventRecord,
  SubscriptionRecord,
  SubscriptionClock,
  SubscriptionFdReadwrite,
} from "./poll-layout.js"

export function watchTable(state: WasiState): GuestWatchTable | undefined {
  const source = state.opts.fs.watches
  if (!source) return
  return (state.watches ??= new GuestWatchTable(source))
}

export function watchOpen(state: WasiState, fd: number, flags: number, out: number): number {
  if (state.descriptors.inForkChild) return ENOSYS
  out >>>= 0
  if (out + 4 > state.memory.bytes().length) return EFAULT
  if ((flags >>> 0) & ~1) return EINVAL
  const entry = openedDescriptor(state.descriptors, fd >>> 0)
  if (!entry) return EBADF
  const resource = entry.resource
  if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY) return EINVAL
  const required = resource.kind === NodeKinds.DIRECTORY ? RIGHT_FD_READDIR : RIGHT_FD_READ
  if ((entry.rightsBase & required) !== required) return ENOTCAPABLE
  const table = watchTable(state)
  if (!table) return ENOTSUP
  // The kernel checks the right again against the slot's current grant when the watch opens.
  const id = state.descriptors.withGrantRight(entry, required, () =>
    table.open(resource.handle, (flags & 1) !== 0),
  )
  // Reacquire after the service round trip; another thread may have grown shared memory.
  state.memory.view().setUint32(out, id, true)
  return SUCCESS
}

export function watchRead(
  state: WasiState,
  id: number,
  buf: number,
  len: number,
  out: number,
): number {
  return writeWatch(state, id >>> 0, buf, len, out, -1)
}

export function watchNext(
  state: WasiState,
  outId: number,
  buf: number,
  len: number,
  out: number,
): number {
  return writeWatch(state, -1, buf, len, out, outId >>> 0)
}

function writeWatch(
  state: WasiState,
  id: number,
  buf: number,
  len: number,
  out: number,
  outId: number,
): number {
  buf >>>= 0
  len >>>= 0
  out >>>= 0
  const size = state.memory.bytes().length
  if ((outId >= 0 && outId + 4 > size) || buf + len > size || out + 4 > size) return EFAULT
  if (
    (len > 0 && buf < out + 4 && out < buf + len) ||
    (outId >= 0 &&
      ((outId < out + 4 && out < outId + 4) || (len > 0 && buf < outId + 4 && outId < buf + len)))
  )
    return EINVAL
  if (outId >= 0) state.memory.view().setUint32(outId, 0, true)
  const result = id >= 0 ? state.watches?.read(id, len) : state.watches?.readNext(len)
  if (!result) return id >= 0 ? EBADF : 6
  if (result.kind === GuestWatchReadKind.ERROR) return result.errno
  const view = state.memory.view()
  if (outId >= 0) view.setUint32(outId, "id" in result ? result.id : 0, true)
  if (result.kind === GuestWatchReadKind.WATCH_ERROR) {
    view.setUint32(out, 0, true)
    return result.errno
  }
  if (result.kind === GuestWatchReadKind.SHORT) {
    view.setUint32(out, result.needed, true)
    return ENOBUFS
  }
  // Reacquire after the service round trip; another thread may have grown shared memory.
  const bytes = state.memory.bytes()
  let at = buf
  for (let index = 0; index < result.records.length; index++) {
    const record = result.records[index]!
    bytes.set(record, at)
    at += record.length
  }
  state.memory.view().setUint32(out, result.length, true)
  return SUCCESS
}

/**
 * How a blocking kernel wait of this image ends: its fatal, job-stop and signal hooks. A lane's
 * call that can park in the kernel takes it: a lock or a FIFO open.
 */
export function wasiWaitControl(opts: WasiOptions): LockWaitControl | undefined {
  if (
    !opts.checkActive &&
    !opts.checkFatal &&
    !opts.isJobStopped &&
    !opts.parkIfJobStopped &&
    !opts.interruptPending &&
    !opts.interrupt &&
    !opts.wait
  )
    return undefined
  const dispatcher = opts.signalDispatcher
  const interruptPending = () =>
    opts.interruptPending?.() ??
    (opts.interrupt !== undefined && controlLoad(opts.interrupt, 0) !== 0)
  return {
    ...(dispatcher
      ? {
          downloadInterruptPending: () =>
            dispatcher.hasDispatcher ? interruptPending() : dispatcher.endRequestPending,
          signalsEndDownload: () => signalsEndDownload(dispatcher),
        }
      : {}),
    checkActive: opts.checkActive,
    ...(opts.checkFatal ? { checkFatal: opts.checkFatal } : {}),
    ...(opts.isJobStopped ? { isJobStopped: opts.isJobStopped } : {}),
    ...(opts.parkIfJobStopped ? { parkIfJobStopped: opts.parkIfJobStopped } : {}),
    interruptPending,
    wait: opts.wait ? (word, expected, ms) => opts.wait!(word, expected, ms) : undefined,
  }
}

const LOCK_WHENCE: Readonly<Partial<Record<number, SeekWhence>>> = {
  [LOCK_WHENCE_SET]: SeekWhence.Set,
  [LOCK_WHENCE_CURRENT]: SeekWhence.Current,
  [LOCK_WHENCE_END]: SeekWhence.End,
}

export function releasePosixHandle(state: WasiState, resource: Resource): void {
  if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY) return
  const tracked = state.posixLockedHandles.delete(resource.handle)
  const locks = state.opts.fs.locks
  if (!locks || !tracked) return
  locks.releasePosix(resource.handle, state.opts.pid ?? 1)
}

/** runtime_fs.fd_flock: advisory whole-file lock (flock(2)), OFD-scoped. */
export function fdFlock(state: WasiState, fd: number, operation: number): number {
  const entry = openedDescriptor(state.descriptors, fd >>> 0)
  if (!entry) return EBADF
  if (entry.resource.kind !== NodeKinds.FILE && entry.resource.kind !== NodeKinds.DIRECTORY)
    return EINVAL
  if ((operation & ~(LOCK_SH | LOCK_EX | LOCK_NB | LOCK_UN)) !== 0) return EINVAL
  const base = operation & ~LOCK_NB
  if (base !== LOCK_SH && base !== LOCK_EX && base !== LOCK_UN) return EINVAL
  const resource = entry.resource
  const locks = state.opts.fs.locks
  if (!locks) return ENOTSUP
  const owner = locks.owner ?? 0
  const ofdId = resourceOfdId(resource, owner)
  const blocking = (operation & LOCK_NB) === 0 && base !== LOCK_UN
  if (!blocking) {
    const err = locks.flock(resource.handle, ofdId, operation, undefined)
    if (err === SUCCESS && base !== LOCK_UN) markResourceOfdLocked(resource, owner)
    return err
  }
  const control = wasiWaitControl(state.opts)
  return runInterruptibleImport(
    state.opts.signalDispatcher,
    () => {
      const err = locks.flock(resource.handle, ofdId, operation, control)
      if (err === EINTR && isInterruptPending(state.opts)) {
        throw new RestartError(RestartClass.SYS)
      }
      if (err === SUCCESS) markResourceOfdLocked(resource, owner)
      return err
    },
    () => EINTR,
  )
}

function writeLockConflict(
  state: WasiState,
  out: number,
  conflict: {
    readonly type: number
    readonly pid: number
    readonly start: number
    readonly len: number
  },
): number {
  const view = state.memory.view()
  if (out + LOCK_CONFLICT_BYTES > view.byteLength) return EFAULT
  view.setUint32(out + LOCK_CONFLICT_TYPE, conflict.type, true)
  view.setInt32(out + LOCK_CONFLICT_PID, conflict.pid, true)
  view.setBigInt64(out + LOCK_CONFLICT_START, BigInt(conflict.start), true)
  view.setBigInt64(out + LOCK_CONFLICT_LENGTH, BigInt(conflict.len), true)
  return SUCCESS
}

/** The WASI right a byte-range lock request of `type` needs: a read lock reads, a write lock writes. */
function lockRight(isGet: boolean, type: number): bigint {
  if (isGet) return 0n
  if (type === F_RDLCK) return RIGHT_FD_READ
  if (type === F_WRLCK) return RIGHT_FD_WRITE
  return 0n
}

/** Where an `fd_lock` request's range lies: `start` bytes from what `whence` names, `len` long. */
interface LockSpan {
  readonly whence: SeekWhence
  readonly start: bigint
  readonly len: bigint
}

function isRangeLockType(type: number): type is typeof F_RDLCK | typeof F_WRLCK | typeof F_UNLCK {
  return type === F_RDLCK || type === F_WRLCK || type === F_UNLCK
}

/**
 * The errno for a request refused with `errno` once its whence is known: a bad range wins, as
 * Linux's `flock_to_posix_lock` resolves the range before the type and fcntl checks the access
 * mode after both.
 */
function refuseLock(fs: FileSystem, handle: FileHandle, span: LockSpan, errno: number): number {
  return lockRangeErrno(fs, handle, span) ?? errno
}

/** `F_GETLK`'s conflict record must fit guest memory; other requests need their access right. */
function lockAccessRefusal(
  state: WasiState,
  entry: Descriptor,
  isGet: boolean,
  right: bigint,
  out: number,
): number {
  if (isGet && out + LOCK_CONFLICT_BYTES > state.memory.bytes().length) return EFAULT
  return (entry.rightsBase & right) === right ? SUCCESS : EBADF
}

/**
 * The errno a request's range earns (EINVAL or EOVERFLOW), or undefined when it is valid or its
 * base cannot be read; the kernel resolves the range again for a request that runs.
 */
function lockRangeErrno(fs: FileSystem, handle: FileHandle, span: LockSpan): number | undefined {
  const base = lockBase(fs, handle, span.whence)
  if (base === undefined) return undefined
  const range = resolveLockRange(base, span.start, span.len)
  if (range === LockRangeFault.NEGATIVE) return EINVAL
  if (range === LockRangeFault.OVERFLOW) return EOVERFLOW
  return undefined
}

/** The offset `whence` names: the file's start, the descriptor's offset or the file's end. */
function lockBase(fs: FileSystem, handle: FileHandle, whence: SeekWhence): bigint | undefined {
  if (whence === SeekWhence.Set) return 0n
  try {
    if (whence === SeekWhence.Current) return fs.seek(handle, 0n, SeekWhence.Current)
    return BigInt(fs.stat(handle).size)
  } catch (error) {
    rethrowStackExhaustion(error)
    // A base the filesystem cannot report leaves the request's own refusal.
    return undefined
  }
}

/** runtime_fs.fd_lock: POSIX (F_GETLK/F_SETLK/F_SETLKW) and OFD byte-range advisory locks. */
export function fdLock(
  state: WasiState,
  fd: number,
  cmd: number,
  type: number,
  whence: number,
  start: bigint,
  len: bigint,
  outPtr: number,
): number {
  // As Linux's fcntl, a bad or path-only descriptor is EBADF before the request is checked.
  const entry = openedDescriptor(state.descriptors, fd >>> 0)
  if (!entry) return EBADF
  if (cmd < F_GETLK || cmd > F_OFD_SETLKW) return EINVAL
  const isGet = cmd === F_GETLK || cmd === F_OFD_GETLK
  // fcntl_getlk refuses an unlock or unknown type first; F_SETLK checks the type after the range.
  if (isGet && type !== F_RDLCK && type !== F_WRLCK) return EINVAL
  const seekWhence = LOCK_WHENCE[whence]
  if (!seekWhence) return EINVAL
  const resource = entry.resource
  if (resource.kind !== NodeKinds.FILE && resource.kind !== NodeKinds.DIRECTORY) return EINVAL
  const span = { whence: seekWhence, start, len }
  if (!isRangeLockType(type)) return refuseLock(state.opts.fs, resource.handle, span, EINVAL)
  const out = outPtr >>> 0
  const right = lockRight(isGet, type)
  const refusal = lockAccessRefusal(state, entry, isGet, right, out)
  if (refusal !== SUCCESS) return refuseLock(state.opts.fs, resource.handle, span, refusal)
  // The kernel checks the right again against the slot's current grant when the request starts.
  const granted = <T>(run: () => T): T =>
    right === 0n ? run() : state.descriptors.withGrantRight(entry, right, run)
  const locks = state.opts.fs.locks
  if (!locks) return ENOTSUP
  const owner = locks.owner ?? 0
  const isOfd = cmd === F_OFD_GETLK || cmd === F_OFD_SETLK || cmd === F_OFD_SETLKW
  if (!isOfd && state.descriptors.inForkChild) return ENOLCK
  const ofdId = isOfd ? resourceOfdId(resource, owner) : undefined
  const range = { type, whence: seekWhence, start, len } as const
  const pid = state.opts.pid ?? 1
  if (isGet) {
    const conflict = locks.getRangeLock(resource.handle, ofdId, range, pid)
    return typeof conflict === "number" ? conflict : writeLockConflict(state, out, conflict)
  }
  const blocking = (cmd === F_SETLKW || cmd === F_OFD_SETLKW) && type !== F_UNLCK
  const finishLock = (err: number): number => {
    if (err !== SUCCESS || type === F_UNLCK) return err
    if (isOfd) {
      markResourceOfdLocked(resource, owner)
      return err
    }
    state.posixLockedHandles.add(resource.handle)
    return err
  }
  if (!blocking) {
    return finishLock(
      granted(() => locks.setRangeLock(resource.handle, ofdId, pid, range, false, undefined)),
    )
  }
  const control = wasiWaitControl(state.opts)
  return runInterruptibleImport(
    state.opts.signalDispatcher,
    () => {
      const err = granted(() =>
        locks.setRangeLock(resource.handle, ofdId, pid, range, true, control),
      )
      if (err === EINTR && isInterruptPending(state.opts)) {
        throw new RestartError(RestartClass.SYS)
      }
      return finishLock(err)
    },
    () => EINTR,
  )
}

export function isInterruptPending(opts: WasiOptions): boolean {
  if (opts.interruptPending) return opts.interruptPending()
  return opts.interrupt !== undefined && controlLoad(opts.interrupt, 0) !== 0
}

function fileReadableBytes(state: WasiState, handle: number): number {
  // SEEK always reaches the kernel and binds the description, even when stat is cached.
  const offset = state.opts.fs.seek(handle, 0n, SeekWhence.Current)
  const size = BigInt(state.opts.fs.stat(handle).size)
  return offset >= size ? 0 : Number(size - offset)
}

function pollFdEvent(
  state: WasiState,
  sub: PollSub,
  watched: Stream[],
  watchedMap: Map<Stream, true>,
) {
  const event = withDescriptor(state.descriptors, sub.fd, RIGHT_POLL_FD_READWRITE, (entry) =>
    pollEntry(state, sub, entry, watched, watchedMap),
  )
  return typeof event === "number" ? failedPollEvent(sub, event) : event
}

function pollEntry(
  state: WasiState,
  sub: PollSub,
  entry: Descriptor,
  watched: Stream[],
  watchedMap: Map<Stream, true>,
) {
  const resource = entry.resource
  let readiness: Readiness
  if (!isStream(resource)) {
    readiness = {
      readable: true,
      writable: true,
      hangup: false,
      nbytes:
        resource.kind === NodeKinds.FILE && sub.type === EVENTTYPE_FD_READ
          ? fileReadableBytes(state, resource.handle)
          : 0,
    }
  } else {
    if (resource.unwatchReadiness && !mapHas(watchedMap, resource)) {
      mapSet(watchedMap, resource, true)
      arrayAppend(watched, resource)
    }
    readiness = resource.readiness()
  }
  // FD_STATE and FD_RDHUP subscriptions see the state a read subscription sees, hangups included,
  // but report only their own mask (ERR|HUP|NVAL for FD_STATE, plus POLLRDHUP for FD_RDHUP).
  const stateType =
    sub.type === EVENTTYPE_FD_STATE || sub.type === EVENTTYPE_FD_RDHUP
      ? EVENTTYPE_FD_READ
      : sub.type
  const polled = pollState(resource.kind, entry.rightsBase, stateType, readiness)
  if (!pollStateReports(sub.type, polled)) return
  return {
    ...sub,
    error: readiness.error ?? SUCCESS,
    nbytes: BigInt(sub.type === EVENTTYPE_FD_READ ? (readiness.nbytes ?? 0) : 0),
    flags: pollEventFlags(pollHangup(resource.kind, stateType, readiness), polled),
  }
}

function failedPollEvent(sub: PollSub, error: number) {
  return { ...sub, error, nbytes: 0n, flags: pollEventFlags(false, pollErrorState(error)) }
}

function selectUnifiedPollWord(
  state: WasiState,
  subscriptions: readonly PollSub[],
): SelectedWaitWord {
  const dirWake = isSharedSingleInt32(state.opts.directoryWake)
    ? state.opts.directoryWake
    : undefined
  const park = isSharedSingleInt32(state.opts.park) ? state.opts.park : undefined
  if (!dirWake && !park) {
    const legacy = observePollNotifications(state, subscriptions)
    return {
      kind: WaitWordKind.LEGACY,
      word: legacy.notification,
      mixedSources: legacy.mixedSources,
    }
  }
  if (dirWake) {
    for (let i = 0; i < subscriptions.length; i++) {
      const resource = state.descriptors.get(subscriptions[i]!.fd)?.resource
      if (resource && isStream(resource) && sameSharedWord(resource.notification, dirWake)) {
        return { kind: WaitWordKind.DIRECTORY, word: dirWake }
      }
    }
  }
  if (park) return { kind: WaitWordKind.PARK, word: park }
  return { kind: WaitWordKind.DIRECTORY, word: dirWake! }
}

function collectPollStreams(state: WasiState, subscriptions: readonly PollSub[]): Stream[] {
  const streams: Stream[] = []
  for (let i = 0; i < subscriptions.length; i++) {
    const resource = state.descriptors.get(subscriptions[i]!.fd)?.resource
    if (!resource || !isStream(resource)) continue
    arrayAppend(streams, resource)
  }
  return streams
}

function findDirectSocketPollNotify(
  state: WasiState,
  subscriptions: readonly PollSub[],
): Int32Array | undefined {
  for (let i = 0; i < subscriptions.length; i++) {
    const resource = state.descriptors.get(subscriptions[i]!.fd)?.resource
    if (resource && isStream(resource) && resource.pollNotify) {
      return resource.pollNotify
    }
  }
  return undefined
}

const LOCAL_READABLE_STATE: Readiness = {
  readable: true,
  writable: false,
  hangup: false,
  poll: PollEvent.POLLIN,
}

function hasPollParkLocalPending(
  state: WasiState,
  subscriptions: readonly PollSub[],
  park: Int32Array | undefined,
): boolean {
  for (let i = 0; i < subscriptions.length; i++) {
    const sub = subscriptions[i]!
    const entry = state.descriptors.get(sub.fd)
    if (!entry) continue
    const resource = entry.resource
    if (!isStream(resource)) continue
    const stateType =
      sub.type === EVENTTYPE_FD_STATE || sub.type === EVENTTYPE_FD_RDHUP
        ? EVENTTYPE_FD_READ
        : sub.type
    const wantRead =
      sub.type === EVENTTYPE_FD_READ &&
      pollStateReports(
        sub.type,
        pollState(resource.kind, entry.rightsBase, stateType, LOCAL_READABLE_STATE),
      )
    if (
      streamReportsLocalPending(
        resource,
        wantRead,
        () =>
          pollStateReports(
            sub.type,
            pollState(resource.kind, entry.rightsBase, stateType, resource.readiness()),
          ),
        park,
      )
    ) {
      return true
    }
  }
  return false
}

function observePollNotifications(
  state: WasiState,
  subscriptions: readonly PollSub[],
): { notification?: ControlCells; mixedSources: boolean } {
  let notification: ControlCells | undefined
  let notificationBuffer: ArrayBufferLike | undefined
  let notificationOffset = 0
  let mixedSources = false
  const observe = (word?: ControlCells) => {
    if (!isSharedSingleInt32(word)) {
      mixedSources = true
      return
    }
    const wordBuffer = typedArrayBuffer(word)
    const wordOffset = typedArrayByteOffset(word)
    if (!notification) {
      notification = word
      notificationBuffer = wordBuffer
      notificationOffset = wordOffset
      return
    }
    if (notificationBuffer !== wordBuffer || notificationOffset !== wordOffset) mixedSources = true
  }
  for (let i = 0; i < subscriptions.length; i++) {
    const resource = state.descriptors.get(subscriptions[i]!.fd)?.resource
    observe(resource && isStream(resource) ? resource.notification : undefined)
  }
  if (state.opts.interrupt) observe(state.opts.interrupt)
  return { notification, mixedSources }
}

type PollEvent = {
  userdata: bigint
  type: number
  error: number
  nbytes: bigint
  flags: number
}

type PollClock = { userdata: bigint; deadline: bigint; clock: SupportedClock }
type PollSub = { userdata: bigint; type: number; fd: number }

interface PollScan {
  /** Time to the next clock, `0` when one has expired. */
  readonly waitMs: number
  /** How many of the ready events are clocks. */
  readonly expiredClocks: number
}

function scanPollOneoff(
  state: WasiState,
  clocks: readonly PollClock[],
  subscriptions: readonly PollSub[],
  ready: PollEvent[],
  watched: Stream[],
  watchedMap: Map<Stream, true>,
): PollScan {
  let waitMs = Infinity
  let expiredClocks = 0
  for (let i = 0; i < clocks.length; i++) {
    const c = clocks[i]!
    const remaining = c.deadline - nowNs(c.clock)
    if (remaining <= 0n) {
      waitMs = 0
      expiredClocks++
      arrayAppend(ready, {
        userdata: c.userdata,
        type: EVENTTYPE_CLOCK,
        error: SUCCESS,
        nbytes: 0n,
        flags: 0,
      })
      continue
    }
    waitMs = Math.min(waitMs, hostWaitMs(remaining))
  }
  for (let i = 0; i < subscriptions.length; i++) {
    const event = pollFdEvent(state, subscriptions[i]!, watched, watchedMap)
    if (event) arrayAppend(ready, event)
  }
  return { waitMs, expiredClocks }
}

function runPollOneoffAttempt(
  state: WasiState,
  clocks: readonly PollClock[],
  subscriptions: readonly PollSub[],
  ready: PollEvent[],
  readyBeforeSignal: boolean,
  sleepDeadline?: SleepDeadline,
): number {
  const watched: Stream[] = []
  const watchedMap = new MapConstructor<Stream, true>()
  const wakeTracker = new PollWakeTracker()
  let hasUnregisteredAdapter = false
  let bindingsChangedDuringPass = false
  let disarmWatchKick: (() => void) | undefined
  const parkWord = isSharedSingleInt32(state.opts.park) ? state.opts.park : undefined
  const clearRegistrations = () => {
    disarmWatchKick?.()
    disarmWatchKick = undefined
    wakeTracker.clear()
  }
  const selectWord = (): SelectedWaitWord => {
    const selected = selectUnifiedPollWord(state, subscriptions)
    if (selected.kind === WaitWordKind.LEGACY) return selected
    const synced = wakeTracker.sync(selected.word, collectPollStreams(state, subscriptions))
    if (synced.changed) bindingsChangedDuringPass = true
    hasUnregisteredAdapter = synced.hasUnregisteredAdapter
    return selected
  }
  const outcome = runUnifiedWaitLoop<number>({
    selectWord,
    syncAfterProbe: () => bindingsChangedDuringPass,
    armWatchKick: () => {
      const arm = state.opts.fs.events?.armWatchKick ?? state.opts.fs.watches?.armWatchKick
      if (arm) disarmWatchKick = arm()
    },
    eventNotifyWord: () => state.opts.fs.events?.eventNotifyWord(),
    netPollNotifyWord: () => findDirectSocketPollNotify(state, subscriptions),
    hasParkLocalPending: () => hasPollParkLocalPending(state, subscriptions, parkWord),
    checkFatal: state.opts.checkFatal ?? state.opts.checkActive,
    parkIfStopped: state.opts.parkIfJobStopped,
    isInterrupted: () => isInterruptPending(state.opts),
    readyBeforeSignal,
    sleepDeadline,
    probe: () => {
      bindingsChangedDuringPass = false
      const { waitMs, expiredClocks } = scanPollOneoff(
        state,
        clocks,
        subscriptions,
        ready,
        watched,
        watchedMap,
      )
      if (ready.length > expiredClocks) return { kind: WaitProbeKind.READY, value: SUCCESS }
      // An expired clock alone is this call's timeout, so a pending signal goes first. Without
      // one the loop times out at once, and `ready` already holds the clock's event.
      return { kind: WaitProbeKind.PENDING, waitMs, hasUnregisteredAdapter }
    },
    wait: state.opts.wait,
    sleep: (ms) => state.opts.sleep(ms),
    cleanup: () => {
      clearRegistrations()
      for (let i = 0; i < watched.length; i++) watched[i]!.unwatchReadiness?.()
    },
  })
  if (outcome.status === WaitLoopStatus.INTERRUPTED) return EINTR
  return outcome.status === WaitLoopStatus.READY ? outcome.value : SUCCESS
}

/** A `poll_oneoff` request whose records validated and parsed, ready to wait. */
export interface PreparedPoll {
  readonly outPtr: number
  readonly neventsPtr: number
  readonly clocks: readonly PollClock[]
  readonly subscriptions: readonly PollSub[]
  /** Records answered without waiting: an unsupported clock or an unknown event type. */
  readonly immediate: readonly PollEvent[]
}

/**
 * Validate and parse `poll_oneoff` records. A number is the WASI errno to return without waiting.
 * `runtime_proc.ppoll` prepares first so that it can validate its mask before it waits.
 */
export function preparePollOneoff(
  state: WasiState,
  inPtr: number,
  outPtr: number,
  nsubs: number,
  neventsPtr: number,
): PreparedPoll | number {
  const view = state.memory.view()
  const memoryError = pollMemoryError(view.byteLength, inPtr, outPtr, nsubs, neventsPtr)
  if (memoryError) return memoryError
  const immediate: PollEvent[] = []
  const clocks: PollClock[] = []
  const subscriptions: PollSub[] = []
  for (let i = 0; i < nsubs; i++) {
    const sub = inPtr + i * SubscriptionRecord.Bytes
    const userdata = view.getBigUint64(sub, true)
    const type = view.getUint8(sub + SubscriptionRecord.Type)
    if (type === EVENTTYPE_CLOCK) {
      const clock = view.getUint32(sub + SubscriptionClock.Id, true)
      if (!isSupportedClock(clock)) {
        arrayAppend(immediate, { userdata, type, error: EINVAL, nbytes: 0n, flags: 0 })
        continue
      }
      const timeout = view.getBigUint64(sub + SubscriptionClock.Timeout, true)
      const abs = (view.getUint16(sub + SubscriptionClock.Flags, true) & SUBCLOCK_ABSTIME) !== 0
      arrayAppend(clocks, { userdata, clock, deadline: abs ? timeout : nowNs(clock) + timeout })
    } else if (
      type === EVENTTYPE_FD_READ ||
      type === EVENTTYPE_FD_WRITE ||
      type === EVENTTYPE_FD_STATE ||
      type === EVENTTYPE_FD_RDHUP
    ) {
      arrayAppend(subscriptions, {
        userdata,
        type,
        fd: view.getUint32(sub + SubscriptionFdReadwrite.Fd, true),
      })
    } else arrayAppend(immediate, { userdata, type, error: EINVAL, nbytes: 0n, flags: 0 })
  }
  return { outPtr, neventsPtr, clocks, subscriptions, immediate }
}

function writePollEvents(state: WasiState, prepared: PreparedPoll, events: readonly PollEvent[]) {
  // A service may have reentered or grown memory while waiting.
  const output = state.memory.view()
  for (let i = 0; i < events.length; i++) {
    const ev = events[i]!
    const at = prepared.outPtr + i * EventRecord.Bytes
    output.setBigUint64(at, ev.userdata, true)
    output.setUint16(at + EventRecord.Error, ev.error, true)
    output.setUint8(at + EventRecord.Type, ev.type)
    output.setBigUint64(at + EventRecord.Nbytes, ev.nbytes, true)
    output.setUint16(at + EventRecord.Flags, ev.flags, true)
  }
  output.setUint32(prepared.neventsPtr, events.length, true)
}

export interface PreparedPollOptions extends InterruptibleImportOptions {
  readonly sleepDeadline?: SleepDeadline | undefined
  /**
   * Ready descriptors win over a pending signal though the guest has no dispatcher, as under
   * `ppoll`'s temporary mask. With a dispatcher they always do.
   */
  readonly readyBeforeSignal?: boolean
}

/**
 * Wait for a prepared poll and write its events. A handler that runs ends the wait with `EINTR`
 * (`NOHAND`). `postEffect: false` leaves delivery after a result to the caller, which
 * `runtime_proc.ppoll` needs so that it restores its mask first.
 */
export function waitPreparedPoll(
  state: WasiState,
  prepared: PreparedPoll,
  options?: PreparedPollOptions,
): number {
  const readyBeforeSignal =
    options?.readyBeforeSignal === true || state.opts.signalDispatcher?.hasDispatcher === true
  return runInterruptibleImport(
    state.opts.signalDispatcher,
    () => {
      const attemptReady: PollEvent[] = []
      for (let i = 0; i < prepared.immediate.length; i++) {
        arrayAppend(attemptReady, prepared.immediate[i]!)
      }
      const loopResult = runPollOneoffAttempt(
        state,
        prepared.clocks,
        prepared.subscriptions,
        attemptReady,
        readyBeforeSignal,
        options?.sleepDeadline,
      )
      // The wait saw an interrupt. Restart unconditionally: the dispatch decides between running
      // a handler (EINTR) and resuming the wait, even when another thread took the signal first.
      if (loopResult === EINTR) throw new RestartError(RestartClass.NOHAND)
      if (loopResult !== SUCCESS) return loopResult
      writePollEvents(state, prepared, attemptReady)
      return SUCCESS
    },
    () => EINTR,
    options,
  )
}

export function pollOneoff(
  state: WasiState,
  inPtr: number,
  outPtr: number,
  nsubs: number,
  neventsPtr: number,
): number {
  const prepared = preparePollOneoff(state, inPtr, outPtr, nsubs, neventsPtr)
  if (typeof prepared === "number") return prepared
  return waitPreparedPoll(state, prepared)
}
