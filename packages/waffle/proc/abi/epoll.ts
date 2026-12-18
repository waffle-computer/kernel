import {
  EBADF,
  EFAULT,
  EINTR,
  EINVAL,
  ENOSYS,
  ENOTCAPABLE,
  EPERM,
  ESTALE,
} from "../../core/control/errno.js"
import { descriptorHandle } from "../../core/descriptor-binding.js"
import {
  descriptorKernelFd,
  descriptorSlotIncarnation,
  MAX_REPLACEMENTS_FOLLOWED,
  type Descriptor,
} from "../../core/descriptors.js"
import type { EpollWaitPollResult, EventFdFileSystem, FileHandle } from "../../core/filesystem.js"
import { NodeKinds } from "../../core/node-kinds.js"
import { RIGHT_POLL_FD_READWRITE } from "../../core/rights.js"
import { isOpenedDescriptor, openedDescriptor } from "../../core/wasi/descriptor-call.js"
import { CLOCK_MONOTONIC, nowNs, type SupportedClock } from "../../core/wasi/constants.js"
import {
  EPOLL_EVENT_BYTES,
  EPOLL_EVENT_DATA_OFFSET,
  EPOLL_MAX_VALID_EVENTS,
  EpollCreateFlag,
  EpollCtlOp,
  EpollWaitPollFlag,
} from "../../core/wasi/event-fd-constants.js"
import {
  WaitLoopStatus,
  WaitProbeKind,
  runUnifiedWaitLoop,
  type WaitLoopOutcome,
} from "../../core/wasi/wait-loop.js"
import {
  RestartClass,
  RestartError,
  runInterruptibleImport,
  SIGSET_BYTES,
} from "../../core/control/signal-restart.js"
import {
  dataViewGetBigUint64,
  dataViewGetUint32,
  dataViewSetInt32,
  numberIsInteger,
  typedArrayByteLength,
  typedArraySet,
} from "../intrinsics.ts"
import { SignalClaim, claimedSignalPending } from "../signals.js"
import {
  createEpollStream,
  holdEventDescription,
  installCreatedEventStream,
  isEpollStream,
  selectEventWaitWord,
  type EventAbiHost,
} from "./event-streams.js"
import { hostErrorErrno } from "./host-error.js"
import type { SignalHandlerBackend } from "./signal-handlers.js"
import { enterTemporaryMask, FORK_LANDING_PENDING, leaveTemporaryMask } from "./temporary-mask.js"

const OUT_COUNT_BYTES = 4

export interface EpollAbiHost extends EventAbiHost {
  readonly span: (ptr: number, length: number) => Uint8Array
  readonly signalBackend: SignalHandlerBackend
  readonly hasPendingLanding: () => boolean
  readonly nowNs?: (clockId: SupportedClock) => bigint
}

interface ResolvedEpollFd {
  readonly handle: FileHandle
  readonly kernelFd: number
  readonly incarnation: number
}

function resolveNonKernelCtlError(
  targetEntry: Descriptor,
  op: number,
  targetKernelFd: number | undefined,
): number {
  if (
    (op === EpollCtlOp.ADD || op === EpollCtlOp.MOD) &&
    (targetEntry.rightsBase & RIGHT_POLL_FD_READWRITE) === 0n
  ) {
    return -ENOTCAPABLE
  }
  const kind = targetEntry.resource.kind
  if (kind === NodeKinds.FILE || kind === NodeKinds.DIRECTORY || targetKernelFd === undefined) {
    return -EPERM
  }
  return -EINVAL
}

export function runEpollCreate1(getHost: () => EpollAbiHost, flags: number): number {
  const host = getHost()
  const events = host.fs.events
  if (!events) return -ENOSYS
  const created = events.epollCreate(flags | 0)
  if (typeof created === "number") return -created
  return installCreatedEventStream(
    host,
    created.handle,
    createEpollStream(getHost, created.handle),
    (flags & EpollCreateFlag.CLOEXEC) !== 0,
  )
}

export function runEpollCtl(
  getHost: () => EpollAbiHost,
  epfd: number,
  op: number,
  targetFd: number,
  eventPtr: number,
): number {
  const host = getHost()
  const events = host.fs.events
  if (!events) return -ENOSYS

  // Step 1: validate 16-byte eventPtr whenever op !== EPOLL_CTL_DEL.
  let eventsMask = 0
  let data = 0n
  if ((op | 0) !== EpollCtlOp.DEL) {
    if (eventPtr >>> 0 === 0) return -EFAULT
    const evView = host.view(eventPtr, EPOLL_EVENT_BYTES)
    eventsMask = dataViewGetUint32(evView, 0, true)
    data = dataViewGetBigUint64(evView, EPOLL_EVENT_DATA_OFFSET, true)
  }

  // Step 2: borrow epfd and targetFd (EBADF).
  if (epfd < 0 || targetFd < 0) return -EBADF
  const { descriptors } = host
  const request = { op: op | 0, eventsMask, data }
  for (let replaced = 0; replaced < MAX_REPLACEMENTS_FOLLOWED; replaced++) {
    const epEntry = openedDescriptor(descriptors, epfd >>> 0)
    if (!epEntry) return -EBADF
    // A path-only target is EBADF, as Linux's `fdget` hides an `O_PATH` file.
    const targetEntry = openedDescriptor(descriptors, targetFd >>> 0)
    if (!targetEntry) return -EBADF
    const result = epollCtlSelected(events, epEntry, targetEntry, request)
    if (result !== -ESTALE) return result
    // Another thread replaced one of the two, so nothing changed. Look that one up again.
    descriptors.forgetReplaced(epfd >>> 0, epEntry)
    descriptors.forgetReplaced(targetFd >>> 0, targetEntry)
  }
  return -EBADF
}

interface EpollCtlRequest {
  readonly op: number
  readonly eventsMask: number
  readonly data: bigint
}

function epollCtlSelected(
  events: EventFdFileSystem,
  epEntry: Descriptor,
  targetEntry: Descriptor,
  { op, eventsMask, data }: EpollCtlRequest,
): number {
  const epKernelFd = descriptorKernelFd(epEntry)
  const targetKernelFd = descriptorKernelFd(targetEntry)
  if (epKernelFd === undefined || targetKernelFd === undefined) {
    return resolveNonKernelCtlError(targetEntry, op, targetKernelFd)
  }

  const errno = events.epollCtl(
    epKernelFd,
    descriptorSlotIncarnation(epEntry) ?? 0,
    op,
    targetKernelFd,
    descriptorSlotIncarnation(targetEntry) ?? 0,
    eventsMask,
    data,
  )
  return errno === 0 ? 0 : -errno
}

function validateEpollPwaitInputs(
  host: EpollAbiHost,
  epfd: number,
  eventsPtr: number,
  maxevents: number,
  sigmaskPtr: number,
  outCountPtr: number,
): { readonly error: number } | { readonly tempMask: bigint | undefined } {
  if (!numberIsInteger(maxevents) || maxevents <= 0 || maxevents > EPOLL_MAX_VALID_EVENTS) {
    return { error: -EINVAL }
  }
  if (eventsPtr >>> 0 === 0 || outCountPtr >>> 0 === 0) return { error: -EFAULT }
  // Validate full output buffer and optional sigmask BEFORE swapping masks or polling the kernel.
  host.view(outCountPtr, OUT_COUNT_BYTES)
  host.span(eventsPtr, maxevents * EPOLL_EVENT_BYTES)
  let tempMask: bigint | undefined
  if (sigmaskPtr >>> 0 !== 0) {
    tempMask = dataViewGetBigUint64(host.view(sigmaskPtr, SIGSET_BYTES), 0, true)
  }
  if (epfd < 0) return { error: -EBADF }
  const entry = host.descriptors.get(epfd >>> 0)
  if (!entry) return { error: -EBADF }
  const ep = resolveEpoll(entry)
  return typeof ep === "number" ? { error: ep } : { tempMask }
}

/** The kernel descriptor of the epoll instance `entry` names, or a negative errno. */
function resolveEpoll(entry: Descriptor): ResolvedEpollFd | number {
  if (!isOpenedDescriptor(entry)) return -EBADF
  if ((entry.rightsBase & RIGHT_POLL_FD_READWRITE) === 0n) return -ENOTCAPABLE
  const kernelFd = descriptorKernelFd(entry)
  const handle = descriptorHandle(entry)
  if (!isEpollStream(entry.resource) || kernelFd === undefined || handle === undefined) {
    return -EINVAL
  }
  return { handle, kernelFd, incarnation: descriptorSlotIncarnation(entry) ?? 0 }
}

function writeEpollReply(
  host: EpollAbiHost,
  eventsPtr: number,
  outCountPtr: number,
  count: number,
  payload: Uint8Array,
): number {
  const bytes = typedArrayByteLength(payload)
  if (bytes > 0) typedArraySet(host.span(eventsPtr, bytes), payload)
  dataViewSetInt32(host.view(outCountPtr, OUT_COUNT_BYTES), 0, count | 0, true)
  return 0
}

function waitEpollBlocking(
  host: EpollAbiHost,
  events: EventFdFileSystem,
  ep: ResolvedEpollFd,
  maxevents: number,
  deadlineNs: bigint | undefined,
  callerFlags: number,
  readNow: (clockId: SupportedClock) => bigint,
  readyBeforeSignal: boolean,
): WaitLoopOutcome<EpollWaitPollResult> {
  const watchToken = events.nextWaitToken()
  let enrolled = false
  let disarmWatchKick: (() => void) | undefined
  return runUnifiedWaitLoop<EpollWaitPollResult>({
    selectWord: () => selectEventWaitWord(host),
    armWatchKick: () => {
      disarmWatchKick = events.armWatchKick()
    },
    eventNotifyWord: () => events.eventNotifyWord(),
    checkFatal: host.checkFatal ?? host.checkActive,
    parkIfStopped: host.parkIfStopped,
    isInterrupted: () => claimedSignalPending(host.signalClaim, host.signalView.signals),
    readyBeforeSignal,
    deadlineNs,
    nowMonoNs: () => readNow(CLOCK_MONOTONIC),
    probe: () => {
      // Mark enrolled before the RPC so thrown exceptions still release the token in cleanup.
      enrolled = true
      const polled = events.epollWaitPoll(
        ep.kernelFd,
        ep.incarnation,
        maxevents,
        watchToken,
        callerFlags,
      )
      if (polled.errno !== 0 || polled.count > 0) {
        return { kind: WaitProbeKind.READY, value: polled }
      }
      return { kind: WaitProbeKind.PENDING, waitMs: Infinity, hasUnregisteredAdapter: false }
    },
    wait: host.wait ? (word, expected, ms) => host.wait!(ms, word, expected) : undefined,
    // Cleanup ONLY releases the wait token & watch-kick; never mutates signal masks.
    cleanup: () => {
      disarmWatchKick?.()
      disarmWatchKick = undefined
      if (enrolled) events.eventFdUnwatch(watchToken)
    },
  })
}

interface EpollWaitCall {
  readonly epfd: number
  readonly eventsPtr: number
  readonly maxevents: number
  readonly timeoutNs: bigint
  /** When a positive `timeoutNs` runs out, however often `epfd` is replaced. */
  readonly deadlineNs: bigint | undefined
  readonly outCountPtr: number
  readonly masked: boolean
}

/** Wait and write the reply. Returns `0` or a negative errno; a host error throws. */
function waitEpoll(
  host: EpollAbiHost,
  events: EventFdFileSystem,
  ep: ResolvedEpollFd,
  call: EpollWaitCall,
): number {
  const { eventsPtr, maxevents, timeoutNs, deadlineNs, outCountPtr } = call
  const callerFlags = host.signalClaim !== SignalClaim.MAIN ? EpollWaitPollFlag.SECONDARY_CALLER : 0
  if (timeoutNs === 0n) {
    const polled = events.epollWaitPoll(ep.kernelFd, ep.incarnation, maxevents, 0, callerFlags)
    if (polled.errno !== 0) return -polled.errno
    return writeEpollReply(host, eventsPtr, outCountPtr, polled.count, polled.payload)
  }

  // Handlers run while the temporary mask is still active, on any image that takes signals, and
  // after the hold ended, so their calls look descriptors up afresh.
  // `NOHAND`: the wait resumes only when no handler ran.
  let interrupted = false
  const waitHeld = () =>
    waitEpollBlocking(
      host,
      events,
      ep,
      maxevents,
      deadlineNs,
      callerFlags,
      host.nowNs ?? nowNs,
      call.masked || host.signalBackend.dispatcher?.hasDispatcher === true,
    )
  const outcome = runInterruptibleImport(
    host.signalBackend.dispatcher,
    () => {
      const waited = holdEventDescription(events, ep.handle, RIGHT_POLL_FD_READWRITE, waitHeld)
      if (waited.status === WaitLoopStatus.INTERRUPTED) {
        interrupted = true
        throw new RestartError(RestartClass.NOHAND)
      }
      return waited
    },
    () => undefined,
    { postEffect: false },
  )
  if (outcome === undefined) return -EINTR
  if (outcome.status === WaitLoopStatus.TIMEOUT) {
    dataViewSetInt32(host.view(outCountPtr, OUT_COUNT_BYTES), 0, 0, true)
    return 0
  }
  const ready = outcome.value
  // The wait had started on an epoll that is no longer at `epfd`, because another thread replaced or
  // closed it. Linux ends the interrupted call with EINTR and never looks at the descriptor again.
  if (interrupted && (ready.errno === ESTALE || ready.errno === EBADF)) return -EINTR
  if (ready.errno !== 0) return -ready.errno
  return writeEpollReply(host, eventsPtr, outCountPtr, ready.count, ready.payload)
}

/**
 * A host error in the wait becomes its errno here, so it returns through the caller's mask
 * restore. Every other throw propagates: nothing may write or wait while the mask is installed.
 */
function waitEpollErrno(
  host: EpollAbiHost,
  events: EventFdFileSystem,
  call: EpollWaitCall,
): number {
  try {
    return host.descriptors.withReplacements(call.epfd, (entry) => {
      const ep = resolveEpoll(entry)
      return typeof ep === "number" ? ep : waitEpoll(host, events, ep, call)
    })
  } catch (error) {
    const errno = hostErrorErrno(error)
    if (errno === undefined) throw error
    return -errno
  }
}

export function runEpollPwait(
  getHost: () => EpollAbiHost,
  epfd: number,
  eventsPtr: number,
  maxevents: number,
  timeoutNs: bigint,
  sigmaskPtr: number,
  outCountPtr: number,
): number {
  const host = getHost()
  const events = host.fs.events
  if (!events) return -ENOSYS

  const validated = validateEpollPwaitInputs(
    host,
    epfd,
    eventsPtr,
    maxevents,
    sigmaskPtr,
    outCountPtr,
  )
  if ("error" in validated) return validated.error

  const readNow = host.nowNs ?? nowNs
  const deadlineNs = timeoutNs > 0n ? readNow(CLOCK_MONOTONIC) + timeoutNs : undefined
  const mask = enterTemporaryMask(host.signalBackend, validated.tempMask)
  if (mask.error !== undefined) return mask.error
  const result = waitEpollErrno(host, events, {
    epfd: epfd >>> 0,
    eventsPtr,
    maxevents,
    timeoutNs,
    deadlineNs,
    outCountPtr,
    masked: mask.previous !== undefined,
  })
  if (result === -EINTR && host.hasPendingLanding()) return FORK_LANDING_PENDING
  // Delivery waits until the reply is written. Without a mask to restore it happens here, so a
  // descriptor that is always ready cannot keep a thread's signal waiting.
  if (mask.previous === undefined) host.signalBackend.dispatcher?.dispatchAfterEffect()
  return leaveTemporaryMask(host.signalBackend, mask.previous, result)
}
