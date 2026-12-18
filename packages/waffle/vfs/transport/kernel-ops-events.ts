import { MAIN_IMAGE, ParkLaneWord } from "../../core/control/park-lane.js"
import {
  EPOLL_CREATE_KNOWN_FLAGS,
  EPOLL_EVENT_DATA_OFFSET,
  EPOLL_MAX_VALID_EVENTS,
  EVENT_FD_WASI_RIGHTS,
  EpollCreateFlag,
  EpollCtlOp,
  EpollWaitPollFlag,
  EventfdFlag,
  SIGNALFD_KNOWN_FLAGS,
  SignalfdFlag,
  TimerfdCreateFlag,
} from "../../core/wasi/event-fd-constants.js"
import { PollEvent } from "../../core/wasi/poll-event.js"
import type { ItimerspecParts } from "../../core/wasi/timer-math.js"
import type { VfsEngine } from "../engine.js"
import { Errno, VfsErrnoError } from "../errno.js"
import { createEpollState, type EpollCaller, type EpollRegistry } from "../kernel/epoll.js"
import type { EventWaitToken } from "../kernel/event-waits.js"
import {
  createEventfdState,
  eventfdPollMask,
  eventfdTryRead,
  eventfdTryWrite,
} from "../kernel/eventfd.js"
import {
  CanonicalOfd,
  FD_RIGHT_POLL,
  FD_RIGHT_READ,
  FD_RIGHT_SET_FLAGS,
  FD_RIGHT_WRITE,
  endpointInstallOptions,
  type ProcessFdEntry,
} from "../kernel/ofd.js"
import { OfdResourceKind } from "../kernel/ofd-resource-kind.js"
import type { FsContext, FsContextTable } from "../kernel/process-table.js"
import {
  awaitSignalfdMaskStable,
  createSignalfdState,
  releaseSignalfdState,
  updateSignalfdMask,
  type SignalfdOwnerBridge,
  type SignalfdState,
} from "../kernel/signalfd.js"
import {
  createTimerfdState,
  timerfdGettime,
  timerfdPollMask,
  timerfdSettime,
  timerfdTryRead,
  type TimerfdClockHooks,
} from "../kernel/timerfd.js"
import {
  type AttachedLaneState,
  type EventWaitSource,
  imageParkLane,
  type RequestSnapshot,
  type SlotWatchTarget,
} from "./dispatcher-state.js"
import { VfsOpcode } from "./lane-layout.js"
import { encodeSlotDescription } from "./slot-description.js"

const EVENTFD_VALID_FLAGS = EventfdFlag.CLOEXEC | EventfdFlag.NONBLOCK | EventfdFlag.SEMAPHORE
const TIMERFD_CREATE_VALID_FLAGS = TimerfdCreateFlag.CLOEXEC | TimerfdCreateFlag.NONBLOCK
const EVENT_FD_GRANT = { base: EVENT_FD_WASI_RIGHTS, inheriting: 0n } as const
const TIMER_SPEC_BYTES = 32
const TIMER_SETTIME_REQUEST_BYTES = 32
const SIGNALFD_META_BYTES = 16

export interface EventOpsHost {
  readonly engine: VfsEngine
  readonly processTable: FsContextTable
  readonly epoll: EpollRegistry
  readonly timerfdClock?: TimerfdClockHooks | undefined
  readonly signalfdBridge?: SignalfdOwnerBridge | undefined
  finishOk(state: AttachedLaneState, res: bigint, frameLen?: number): void
  enrollWait(
    state: AttachedLaneState,
    source: EventWaitSource,
    tokenId: number,
    waiters: Set<EventWaitToken>,
    slotWatch?: SlotWatchTarget,
  ): void
  unwatchWait(state: AttachedLaneState, tokenId: number): number
}

function isLaneMainSignalClaim(state: AttachedLaneState, flags: number): boolean {
  if ((flags & EpollWaitPollFlag.SECONDARY_CALLER) !== 0) return false
  const words = imageParkLane(state)
  return words ? Atomics.load(words, ParkLaneWord.SECONDARY_TASK) === MAIN_IMAGE : true
}

function epollCallerOf(proc: FsContext, state: AttachedLaneState, flags = 0): EpollCaller {
  return {
    pid: proc.taskPid,
    contextKey: state.activeContextKey,
    isMainClaim: isLaneMainSignalClaim(state, flags),
  }
}

function expectedIncarnationOf(word: bigint): number | undefined {
  const inc = Number(BigInt.asUintN(32, word))
  return inc === 0 ? undefined : inc
}

function encodeItimerspec(spec: ItimerspecParts, target: Uint8Array): number {
  const dv = new DataView(target.buffer, target.byteOffset, TIMER_SPEC_BYTES)
  dv.setBigInt64(0, spec.intervalSec, true)
  dv.setBigInt64(8, BigInt(spec.intervalNsec), true)
  dv.setBigInt64(16, spec.valueSec, true)
  dv.setBigInt64(24, BigInt(spec.valueNsec), true)
  return TIMER_SPEC_BYTES
}

function encodeSignalfdMeta(ofdId: bigint, mask: bigint, target: Uint8Array): number {
  const dv = new DataView(target.buffer, target.byteOffset, SIGNALFD_META_BYTES)
  dv.setBigUint64(0, ofdId, true)
  dv.setBigUint64(8, mask, true)
  return SIGNALFD_META_BYTES
}

function requireEventEntry(
  proc: FsContext,
  state: AttachedLaneState,
  fd: number,
  right: bigint,
  expectedIncarnation: number | undefined,
): ProcessFdEntry {
  const entry = proc.fds.require(fd, right, state.descriptors)
  if (expectedIncarnation !== undefined && entry.slotIncarnation !== expectedIncarnation) {
    throw new VfsErrnoError(Errno.ESTALE, `Descriptor ${fd} slot incarnation mismatch`)
  }
  return entry
}

function installCreatedEventFd(
  host: EventOpsHost,
  state: AttachedLaneState,
  ofd: CanonicalOfd,
  cloexec: boolean,
): void {
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const fd = proc.fds.install(ofd, endpointInstallOptions(ofd.resource, EVENT_FD_GRANT, cloexec))
  state.descriptors.opened(fd)
  host.finishOk(state, BigInt(fd), encodeSlotDescription(proc.fds.describe(fd), state.view.payload))
}

function handleEventfdCreate(host: EventOpsHost, state: AttachedLaneState, req: RequestSnapshot) {
  if ((req.flags & ~EVENTFD_VALID_FLAGS) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid eventfd flags ${req.flags}`)
  }
  const initval = Number(BigInt.asUintN(32, req.arg0))
  const nonBlock = (req.flags & EventfdFlag.NONBLOCK) !== 0
  const cloexec = (req.flags & EventfdFlag.CLOEXEC) !== 0
  const evState = createEventfdState(initval, req.flags)
  const ofd = new CanonicalOfd({ kind: OfdResourceKind.EVENTFD, state: evState }, { nonBlock })
  evState.onNotify = (mask) => host.epoll.notifyOfd(ofd, mask)
  installCreatedEventFd(host, state, ofd, cloexec)
}

function handleCounterEventRead(
  host: EventOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
  expectedKind: typeof OfdResourceKind.EVENTFD | typeof OfdResourceKind.TIMERFD,
): void {
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const entry = requireEventEntry(
    proc,
    state,
    Number(req.arg0),
    FD_RIGHT_READ,
    expectedIncarnationOf(req.arg1),
  )
  if (entry.ofd.resource.kind !== expectedKind) {
    throw new VfsErrnoError(Errno.EINVAL, `Descriptor is not a ${expectedKind}`)
  }
  const value =
    entry.ofd.resource.kind === OfdResourceKind.EVENTFD
      ? eventfdTryRead(entry.ofd.resource.state)
      : timerfdTryRead(entry.ofd.resource.state)
  if (value === null) {
    const watchToken = Number(BigInt.asUintN(32, req.arg2))
    host.enrollWait(state, entry.ofd, watchToken, entry.ofd.resource.state.waiterTokens)
    throw new VfsErrnoError(Errno.EAGAIN, `${expectedKind} is not readable`)
  }
  host.finishOk(state, value, 0)
}

function handleEventfdRead(host: EventOpsHost, state: AttachedLaneState, req: RequestSnapshot) {
  handleCounterEventRead(host, state, req, OfdResourceKind.EVENTFD)
}

function handleEventfdWrite(host: EventOpsHost, state: AttachedLaneState, req: RequestSnapshot) {
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const watchToken = Number(BigInt.asUintN(32, req.arg2))
  const expectedInc = expectedIncarnationOf(req.arg2 >> 32n)
  const entry = requireEventEntry(proc, state, Number(req.arg0), FD_RIGHT_WRITE, expectedInc)
  if (entry.ofd.resource.kind !== OfdResourceKind.EVENTFD) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor is not an eventfd")
  }
  const value = BigInt.asUintN(64, req.arg1)
  if (!eventfdTryWrite(entry.ofd.resource.state, value)) {
    host.enrollWait(state, entry.ofd, watchToken, entry.ofd.resource.state.waiterTokens)
    throw new VfsErrnoError(Errno.EAGAIN, "eventfd counter would overflow")
  }
  host.finishOk(state, 0n, 0)
}

function handleTimerfdCreate(host: EventOpsHost, state: AttachedLaneState, req: RequestSnapshot) {
  if ((req.flags & ~TIMERFD_CREATE_VALID_FLAGS) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid timerfd flags ${req.flags}`)
  }
  const clockId = Number(req.arg0)
  const nonBlock = (req.flags & TimerfdCreateFlag.NONBLOCK) !== 0
  const cloexec = (req.flags & TimerfdCreateFlag.CLOEXEC) !== 0
  const tfdState = createTimerfdState(clockId, req.flags, host.timerfdClock)
  const ofd = new CanonicalOfd({ kind: OfdResourceKind.TIMERFD, state: tfdState }, { nonBlock })
  tfdState.onNotify = (mask) => host.epoll.notifyOfd(ofd, mask)
  installCreatedEventFd(host, state, ofd, cloexec)
}

function handleTimerfdSettime(host: EventOpsHost, state: AttachedLaneState, req: RequestSnapshot) {
  if (req.payload.byteLength < TIMER_SETTIME_REQUEST_BYTES) {
    throw new VfsErrnoError(Errno.EINVAL, "Invalid timerfd_settime payload")
  }
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const entry = requireEventEntry(
    proc,
    state,
    Number(req.arg0),
    FD_RIGHT_SET_FLAGS,
    expectedIncarnationOf(req.arg1),
  )
  if (entry.ofd.resource.kind !== OfdResourceKind.TIMERFD) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor is not a timerfd")
  }
  const dv = new DataView(req.payload.buffer, req.payload.byteOffset, TIMER_SETTIME_REQUEST_BYTES)
  const old = timerfdSettime(entry.ofd.resource.state, req.flags, {
    intervalSec: dv.getBigInt64(0, true),
    intervalNsec: Number(dv.getBigInt64(8, true)),
    valueSec: dv.getBigInt64(16, true),
    valueNsec: Number(dv.getBigInt64(24, true)),
  })
  host.finishOk(state, 0n, encodeItimerspec(old, state.view.payload))
}

function handleTimerfdGettime(host: EventOpsHost, state: AttachedLaneState, req: RequestSnapshot) {
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const entry = requireEventEntry(
    proc,
    state,
    Number(req.arg0),
    FD_RIGHT_READ,
    expectedIncarnationOf(req.arg1),
  )
  if (entry.ofd.resource.kind !== OfdResourceKind.TIMERFD) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor is not a timerfd")
  }
  const curr = timerfdGettime(entry.ofd.resource.state)
  host.finishOk(state, 0n, encodeItimerspec(curr, state.view.payload))
}

function handleTimerfdRead(host: EventOpsHost, state: AttachedLaneState, req: RequestSnapshot) {
  handleCounterEventRead(host, state, req, OfdResourceKind.TIMERFD)
}

async function handleSignalfdCreate(
  host: EventOpsHost,
  state: AttachedLaneState,
  proc: FsContext,
  rawMask: bigint,
  flags: number,
): Promise<void> {
  const nonBlock = (flags & SignalfdFlag.NONBLOCK) !== 0
  const cloexec = (flags & SignalfdFlag.CLOEXEC) !== 0
  const sfdState = createSignalfdState(rawMask)
  const bridge = host.signalfdBridge
  const ofd = new CanonicalOfd(
    { kind: OfdResourceKind.SIGNALFD, state: sfdState },
    {
      nonBlock,
      onFinalRelease: (released) => releaseSignalfdState(released.id, sfdState, bridge),
    },
  )
  sfdState.onMaskCommitted = (mask) => host.epoll.notifySignalfdMaskChanged(ofd, mask)
  const reservation = proc.fds.reserveSlot(0)
  try {
    if (bridge) await bridge.setMask(ofd.id, sfdState.mask)
    const fd = reservation.commit(
      ofd,
      endpointInstallOptions(ofd.resource, EVENT_FD_GRANT, cloexec),
    )
    state.descriptors.opened(fd)
    const metaLen = encodeSignalfdMeta(ofd.id, sfdState.mask, state.view.payload)
    const descLen = encodeSlotDescription(
      proc.fds.describe(fd),
      state.view.payload.subarray(metaLen),
    )
    host.finishOk(state, BigInt(fd), metaLen + descLen)
  } catch (err) {
    reservation.release()
    await ofd.drop().catch(() => {})
    throw err
  }
}

async function handleSignalfdOpen(
  host: EventOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
): Promise<void> {
  if ((req.flags & ~SIGNALFD_KNOWN_FLAGS) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid signalfd flags ${req.flags}`)
  }
  const fd = Number(req.arg0)
  const rawMask = BigInt.asUintN(64, req.arg1)
  const proc = host.processTable.requireProcess(state.activeContextKey)
  if (fd === -1) {
    await handleSignalfdCreate(host, state, proc, rawMask, req.flags)
    return
  }
  const entry = requireEventEntry(
    proc,
    state,
    fd,
    FD_RIGHT_SET_FLAGS,
    expectedIncarnationOf(req.arg2),
  )
  if (entry.ofd.resource.kind !== OfdResourceKind.SIGNALFD) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor is not a signalfd")
  }
  const ofd = entry.ofd
  const sfdState = entry.ofd.resource.state
  ofd.pinIo()
  try {
    const mask = await updateSignalfdMask(ofd.id, sfdState, rawMask, host.signalfdBridge)
    const len = encodeSignalfdMeta(ofd.id, mask, state.view.payload)
    host.finishOk(state, BigInt(fd), len)
  } finally {
    await ofd.unpinIo()
  }
}

async function handleSignalfdInfo(
  host: EventOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
): Promise<void> {
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const entry = requireEventEntry(
    proc,
    state,
    Number(req.arg0),
    FD_RIGHT_READ,
    expectedIncarnationOf(req.arg1),
  )
  if (entry.ofd.resource.kind !== OfdResourceKind.SIGNALFD) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor is not a signalfd")
  }
  const ofd = entry.ofd
  const sfdState = entry.ofd.resource.state
  ofd.pinIo()
  try {
    await awaitSignalfdMaskStable(sfdState)
    const watchToken = Number(BigInt.asUintN(32, req.arg2))
    host.enrollWait(state, ofd, watchToken, sfdState.waiterTokens)
    const len = encodeSignalfdMeta(ofd.id, sfdState.mask, state.view.payload)
    host.finishOk(state, BigInt(sfdState.maskEpoch >>> 0), len)
  } finally {
    await ofd.unpinIo()
  }
}

async function awaitAndFinishEpollPoll(
  host: EventOpsHost,
  proc: FsContext,
  state: AttachedLaneState,
  epfd: number,
  epInc: number | undefined,
  initialEntry: ProcessFdEntry,
  initialPending: readonly Promise<void>[],
  finish: (entry: ProcessFdEntry) => void,
): Promise<void> {
  let entry = initialEntry
  let pending: readonly Promise<void>[] | undefined = initialPending
  while (pending) {
    const ofd = entry.ofd
    ofd.pinIo()
    try {
      await Promise.all(pending.map((p) => p.catch(() => {})))
    } finally {
      await ofd.unpinIo()
    }
    if (state.detached || state.activeContextKey !== proc.contextKey) {
      throw new VfsErrnoError(Errno.EBADF, "Caller lane detached while awaiting signalfd mask")
    }
    entry = requireEventEntry(proc, state, epfd, FD_RIGHT_POLL, epInc)
    if (entry.ofd.resource.kind !== OfdResourceKind.EPOLL) {
      throw new VfsErrnoError(Errno.EINVAL, "Descriptor is no longer an epoll instance")
    }
    pending = host.epoll.collectPendingSignalfdUpdates(entry.ofd.resource.state)
  }
  finish(entry)
}

function finishEpollEventFdPoll(
  host: EventOpsHost,
  proc: FsContext,
  state: AttachedLaneState,
  req: RequestSnapshot,
  entry: ProcessFdEntry,
  watchToken: number,
): void {
  const ofd = entry.ofd
  const res = ofd.resource
  if (res.kind !== OfdResourceKind.EPOLL) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor is no longer an epoll instance")
  }
  const slotWatch: SlotWatchTarget = { fds: proc.fds, fd: entry.fd, slotId: entry.slotId }
  const evaluated = host.epoll.evaluate(res.state, epollCallerOf(proc, state, req.flags), 1, false)
  const mask = evaluated.events.length > 0 ? PollEvent.POLLIN : 0
  host.enrollWait(state, ofd, watchToken, res.state.waiterTokens, slotWatch)
  host.finishOk(state, BigInt(mask), 0)
}

async function finishSignalfdEventFdPoll(
  host: EventOpsHost,
  state: AttachedLaneState,
  ofd: CanonicalOfd,
  sfdState: SignalfdState,
  watchToken: number,
  slotWatch: SlotWatchTarget,
): Promise<void> {
  ofd.pinIo()
  try {
    await awaitSignalfdMaskStable(sfdState)
    host.enrollWait(state, ofd, watchToken, sfdState.waiterTokens, slotWatch)
    const len = encodeSignalfdMeta(ofd.id, sfdState.mask, state.view.payload)
    host.finishOk(state, BigInt(sfdState.maskEpoch >>> 0), len)
  } finally {
    await ofd.unpinIo()
  }
}

function handleEventFdPoll(
  host: EventOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
): Promise<void> | void {
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const fd = Number(req.arg0)
  const expectedInc = expectedIncarnationOf(req.arg1)
  const entry = requireEventEntry(proc, state, fd, FD_RIGHT_POLL, expectedInc)
  const watchToken = Number(BigInt.asUintN(32, req.arg2))
  const ofd = entry.ofd
  const res = ofd.resource
  const slotWatch: SlotWatchTarget = { fds: proc.fds, fd: entry.fd, slotId: entry.slotId }
  if (res.kind === OfdResourceKind.EVENTFD) {
    const mask = eventfdPollMask(res.state)
    host.enrollWait(state, ofd, watchToken, res.state.waiterTokens, slotWatch)
    host.finishOk(state, BigInt(mask), 0)
    return
  }
  if (res.kind === OfdResourceKind.TIMERFD) {
    const mask = timerfdPollMask(res.state)
    host.enrollWait(state, ofd, watchToken, res.state.waiterTokens, slotWatch)
    host.finishOk(state, BigInt(mask), 0)
    return
  }
  if (res.kind === OfdResourceKind.EPOLL) {
    const pending = host.epoll.collectPendingSignalfdUpdates(res.state)
    if (!pending) {
      finishEpollEventFdPoll(host, proc, state, req, entry, watchToken)
      return
    }
    return awaitAndFinishEpollPoll(host, proc, state, fd, expectedInc, entry, pending, (live) => {
      finishEpollEventFdPoll(host, proc, state, req, live, watchToken)
    })
  }
  if (res.kind !== OfdResourceKind.SIGNALFD) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor is not a kernel event descriptor")
  }
  if (!res.state.maskUpdating) {
    host.enrollWait(state, ofd, watchToken, res.state.waiterTokens, slotWatch)
    const len = encodeSignalfdMeta(ofd.id, res.state.mask, state.view.payload)
    host.finishOk(state, BigInt(res.state.maskEpoch >>> 0), len)
    return
  }
  return finishSignalfdEventFdPoll(host, state, ofd, res.state, watchToken, slotWatch)
}

function handleEpollCreate(host: EventOpsHost, state: AttachedLaneState, req: RequestSnapshot) {
  if ((req.flags & ~EPOLL_CREATE_KNOWN_FLAGS) !== 0) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid epoll_create1 flags ${req.flags}`)
  }
  const cloexec = (req.flags & EpollCreateFlag.CLOEXEC) !== 0
  const epState = createEpollState(req.flags)
  const ofd = new CanonicalOfd({ kind: OfdResourceKind.EPOLL, state: epState }, { nonBlock: false })
  host.epoll.bindEpollOfd(ofd)
  installCreatedEventFd(host, state, ofd, cloexec)
}

async function handleEpollCtl(
  host: EventOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
): Promise<void> {
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const op = req.flags | 0
  const epfd = Number(BigInt.asIntN(32, req.arg0))
  const epInc = expectedIncarnationOf(req.arg0 >> 32n)
  const targetFd = Number(BigInt.asIntN(32, req.arg1))
  const targetInc = expectedIncarnationOf(req.arg1 >> 32n)
  const rawEvents = Number(BigInt.asUintN(32, req.arg2))
  let data = 0n
  if (op !== EpollCtlOp.DEL && req.payload.byteLength >= EPOLL_EVENT_DATA_OFFSET) {
    const dv = new DataView(req.payload.buffer, req.payload.byteOffset, EPOLL_EVENT_DATA_OFFSET)
    data = dv.getBigUint64(0, true)
  }
  const epEntry = requireEventEntry(proc, state, epfd, 0n, epInc)
  const targetRight = op === EpollCtlOp.ADD || op === EpollCtlOp.MOD ? FD_RIGHT_POLL : 0n
  const targetEntry = requireEventEntry(proc, state, targetFd, targetRight, targetInc)
  await host.epoll.ctl({
    epOfd: epEntry.ofd,
    targetOfd: targetEntry.ofd,
    targetFd,
    op,
    rawEvents,
    data,
    caller: epollCallerOf(proc, state),
    fds: proc.fds,
    isStillValid: () => !state.detached && state.activeContextKey === proc.contextKey,
  })
  host.finishOk(state, 0n, 0)
}

function finishEpollWaitPoll(
  host: EventOpsHost,
  proc: FsContext,
  state: AttachedLaneState,
  req: RequestSnapshot,
  entry: ProcessFdEntry,
  maxevents: number,
  watchToken: number,
): void {
  if (entry.ofd.resource.kind !== OfdResourceKind.EPOLL) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor is no longer an epoll instance")
  }
  const ep = entry.ofd.resource.state
  const result = host.epoll.evaluate(
    ep,
    epollCallerOf(proc, state, req.flags),
    maxevents,
    true,
    state.view.payload,
  )
  if (result.events.length === 0 && watchToken !== 0) {
    const slotWatch: SlotWatchTarget = { fds: proc.fds, fd: entry.fd, slotId: entry.slotId }
    host.enrollWait(state, entry.ofd, watchToken, ep.waiterTokens, slotWatch)
  }
  host.finishOk(state, BigInt(result.events.length), result.payloadBytes)
}

function handleEpollWaitPoll(
  host: EventOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
): Promise<void> | void {
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const epfd = Number(BigInt.asIntN(32, req.arg0))
  const epInc = expectedIncarnationOf(req.arg1)
  const maxevents = Number(BigInt.asIntN(32, req.arg1 >> 32n))
  const watchToken = Number(BigInt.asUintN(32, req.arg2))
  if (!Number.isInteger(maxevents) || maxevents <= 0 || maxevents > EPOLL_MAX_VALID_EVENTS) {
    throw new VfsErrnoError(Errno.EINVAL, `Invalid epoll_pwait maxevents ${maxevents}`)
  }
  const entry = requireEventEntry(proc, state, epfd, FD_RIGHT_POLL, epInc)
  if (entry.ofd.resource.kind !== OfdResourceKind.EPOLL) {
    throw new VfsErrnoError(Errno.EINVAL, "Descriptor is not an epoll instance")
  }
  const pending = host.epoll.collectPendingSignalfdUpdates(entry.ofd.resource.state)
  if (!pending) {
    finishEpollWaitPoll(host, proc, state, req, entry, maxevents, watchToken)
    return
  }
  return awaitAndFinishEpollPoll(host, proc, state, epfd, epInc, entry, pending, (live) => {
    finishEpollWaitPoll(host, proc, state, req, live, maxevents, watchToken)
  })
}

function handleEpollNotifySignal(
  host: EventOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
) {
  const proc = host.processTable.requireProcess(state.activeContextKey)
  const signo = Number(BigInt.asIntN(32, req.arg0))
  host.epoll.notifySignalPublished(proc.taskPid, signo)
  host.finishOk(state, 0n, 0)
}

/** The named-semaphore opcodes are consecutive. Their module loads with the first of them. */
function isSemaphoreOpcode(opcode: number): boolean {
  return opcode >= VfsOpcode.SEM_ATTACH && opcode <= VfsOpcode.SEM_VALUE
}

/** Dispatch eventfd, timerfd, signalfd, semaphore, and event-wait opcodes on `VfsKernelDispatcher`. */
export async function dispatchEventOp(
  host: EventOpsHost,
  state: AttachedLaneState,
  req: RequestSnapshot,
): Promise<boolean> {
  switch (req.opcode) {
    case VfsOpcode.EVENTFD_CREATE:
      handleEventfdCreate(host, state, req)
      return true
    case VfsOpcode.EVENTFD_READ:
      handleEventfdRead(host, state, req)
      return true
    case VfsOpcode.EVENTFD_WRITE:
      handleEventfdWrite(host, state, req)
      return true
    case VfsOpcode.TIMERFD_CREATE:
      handleTimerfdCreate(host, state, req)
      return true
    case VfsOpcode.TIMERFD_SETTIME:
      handleTimerfdSettime(host, state, req)
      return true
    case VfsOpcode.TIMERFD_GETTIME:
      handleTimerfdGettime(host, state, req)
      return true
    case VfsOpcode.TIMERFD_READ:
      handleTimerfdRead(host, state, req)
      return true
    case VfsOpcode.SIGNALFD_OPEN:
      await handleSignalfdOpen(host, state, req)
      return true
    case VfsOpcode.SIGNALFD_INFO:
      await handleSignalfdInfo(host, state, req)
      return true
    case VfsOpcode.EVENT_FD_POLL: {
      const pending = handleEventFdPoll(host, state, req)
      if (pending) await pending
      return true
    }
    case VfsOpcode.EVENT_FD_UNWATCH: {
      const slot = host.unwatchWait(state, Number(BigInt.asUintN(32, req.arg0)))
      host.finishOk(state, BigInt(slot), 0)
      return true
    }
    case VfsOpcode.EPOLL_CREATE:
      handleEpollCreate(host, state, req)
      return true
    case VfsOpcode.EPOLL_CTL:
      await handleEpollCtl(host, state, req)
      return true
    case VfsOpcode.EPOLL_WAIT_POLL: {
      const pending = handleEpollWaitPoll(host, state, req)
      if (pending) await pending
      return true
    }
    case VfsOpcode.EPOLL_NOTIFY_SIGNAL:
      handleEpollNotifySignal(host, state, req)
      return true
    default:
      if (!isSemaphoreOpcode(req.opcode)) return false
      return (await import("./kernel-ops-semaphores.js")).dispatchSemaphoreOp(host, state, req)
  }
}
