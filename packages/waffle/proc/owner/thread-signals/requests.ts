import {
  ArbiterState,
  MAIN_THREAD_ID,
  readArbiter,
  THREAD_ID_LIMIT,
} from "../../directory/arbiter.js"
import { isProtectedInit } from "../../directory/boot-state.js"
import { ENOSYS } from "../../../core/control/errno.js"
import { directoryLogicalMembers, directoryState, wakeDirectory } from "../../directory.js"
import {
  CATCHABLE_SIGNALS_MASK,
  checkedSignalNumber,
  isCatchableSignal,
  isJobControlSignal,
  QueuedValueAction,
  signalBit,
  stopsByDefault,
  wakeParkWord,
} from "../../signals.js"
import { ProcessErrno, ProcessError, Signal } from "../../types.js"
import {
  checkImageCaller,
  checkSignalCaller,
  deliverToCallerRow,
  type GuestSignalOutcome,
  queueJobControlForMain,
} from "../signals.ts"
import { OwnerFaulted } from "../pipes/fence.ts"
import type { OwnerImage, OwnerRoot } from "../spawn.ts"
import {
  continueForThread,
  discardLogicalPending,
  type GuestMaskOutcome,
  stopForDelivery,
  terminateForDelivery,
} from "../stop.ts"
import {
  changedMask,
  deliverableThreadSignal,
  deliverThreadSignals,
  ignoredAtSend,
  lowestSignal,
  type SignalTarget,
  threadPendingSignals,
  type ThreadDelivery,
  type ThreadSignals,
} from "./pending.ts"
import {
  routeProcessSignals,
  routeRowSignals,
  sharedPendingSignals,
  takeSharedSignal,
} from "./shared.ts"
import {
  announceThreadExit,
  isSignalThread,
  type OwnerThreads,
  type SignalThread,
  type ThreadImage,
} from "../threads.ts"
import {
  type DecodedThreadOwnerRequest,
  encodeSignalSetReply,
  encodeThreadSignalWaitReply,
  ThreadOwnerRequestKind,
  type ThreadSignalWaitClaim,
} from "../thread-codec.ts"
import type { ClaimedQueuedValue, SelfSendCode } from "../timer-codec.js"
import type { PendingSignals } from "./store.ts"

type DirectoryProcess = ReturnType<typeof directoryState>

/** A shared secondary of a process row, the only image with its own mask and pending set. */
export type ThreadSignalImage = OwnerImage & { readonly threadSignals: ThreadSignals }

export function hasThreadSignals(image: OwnerImage): image is ThreadSignalImage {
  return image.threadSignals !== undefined
}

function pendingStore(root: OwnerRoot): PendingSignals {
  if (!root.pendingSignals) throw new ProcessError(ProcessErrno.NOTSUP, "signal store unavailable")
  return root.pendingSignals
}

function ownerThreads(root: OwnerRoot): OwnerThreads {
  if (!root.threads) throw new ProcessError(ProcessErrno.NOTSUP, "thread table unavailable")
  return root.threads
}

/** The secondary an image's own request names. */
function ownTarget(image: ThreadSignalImage): SignalTarget {
  return { key: image.key, signals: image.threadSignals }
}

/** Nothing delivered: report only the closing jobs the caller's check swept. */
function sweptOnly(preSwept: readonly number[]): GuestSignalOutcome {
  return { pids: preSwept, fatalPids: preSwept, signal: preSwept.length > 0 ? Signal.SIGKILL : 0 }
}

function withPid(pids: readonly number[], pid: number): number[] {
  return pids.includes(pid) ? Array.from(pids) : pids.concat(pid)
}

/**
 * Guest `thread_kill(local, sig)`: `tgkill` within the caller's process, in one owner turn. The
 * target is looked up as `thread_id_of` looks it up (`SRCH`); `sig` 0 only probes it. A process
 * that selected its exit takes nothing, and an image of a sealed exec is refused (`SRCH`). To the
 * main image it is process delivery to the caller's own row, and `SIGKILL` and `SIGSTOP` act
 * process-wide wherever they are sent. Any other signal follows Linux's order on the target
 * secondary (`sendToThread`).
 */
export function serveThreadKill(
  image: OwnerImage,
  selector: number,
  signal: number,
  code: SelfSendCode,
): GuestSignalOutcome {
  const sig = signal === 0 ? 0 : checkedSignalNumber(signal)
  if (selector < MAIN_THREAD_ID || selector >= THREAD_ID_LIMIT)
    throw new ProcessError(ProcessErrno.INVAL, "thread selector out of range")
  const threads = ownerThreads(image.root)
  const preSwept = checkSignalCaller(image)
  const row = directoryState(image.handle)
  // Its threads are ending with it, the caller among them: no lookup can tell them apart.
  if (readArbiter(row.signals.arbiter).kind !== ArbiterState.RUNNING) return sweptOnly(preSwept)
  const target = threads.signalTarget(image, selector)
  if (sig === 0) return sweptOnly(preSwept)
  const sent = { code, pid: row.processIdentity.pid, uid: image.caller.uid, value: 0 }
  if (!isCatchableSignal(sig)) return deliverToCallerRow(image, row, sig, sent, preSwept)
  if (target.tid === MAIN_THREAD_ID && isJobControlSignal(sig))
    return sendJobControlToMain(image, row, target, sig, sent, preSwept)
  if (target.tid === MAIN_THREAD_ID) return deliverToCallerRow(image, row, sig, sent, preSwept)
  // A member's thread has no mask of its own and blocks every catchable signal for good.
  if (!isSignalThread(target)) return sweptOnly(preSwept)
  return sendToThread(image, row, target, sig, sent, preSwept)
}

/**
 * Linux's `prepare_signal`, `sig_ignored` and `complete_signal` for one secondary. The send-time
 * effects apply whatever the mask or disposition: a stop signal discards pending `SIGCONT` from
 * the process and every thread, and `SIGCONT` resumes the process and discards pending stops. A
 * signal ignored at send is dropped; any other joins the thread's set and is delivered at once if
 * its mask leaves it unblocked.
 */
function sendToThread(
  image: OwnerImage,
  row: DirectoryProcess,
  target: SignalThread,
  signal: number,
  sent: ClaimedQueuedValue,
  preSwept: readonly number[],
): GuestSignalOutcome {
  const root = image.root
  const store = pendingStore(root)
  const logicalPid = row.processIdentity.pid
  const cells = row.signals.signalState
  const protectedInit = isProtectedInit(root, logicalPid)
  const members = directoryLogicalMembers(root.directory, logicalPid)
  if (stopsByDefault(signal)) discardLogicalPending(root, [Signal.SIGCONT], members)
  if (!ignoredAtSend(target.signals, cells, signal, protectedInit))
    store.addThread(target.key, signal, sent)
  const delivery = deliverThreadSignals(store, target, cells, protectedInit)
  const caught = deliverableThreadSignal(store, target, signal)
  // A blocked signal stays pending: a `sigtimedwait` on the thread takes it.
  if (!caught && (store.threadPending(target.key) & signalBit(signal)) !== 0n)
    wakeParkWord(target.park)
  if (signal === Signal.SIGCONT)
    continueForThread(root, logicalPid, members, caught ? target.key : undefined)
  return actOnDelivery(root, row, target, delivery, caught ? signal : 0, preSwept)
}

/**
 * A job-control signal sent to the main image. Linux applies the send-time effects to the
 * whole process, as `sendToThread` does, then keeps the signal in the main thread's own set. A
 * caught or blocked one is queued there with its siginfo, and no secondary takes it; any
 * other takes the process's job-control path, where its default stops or continues the process.
 */
function sendJobControlToMain(
  image: OwnerImage,
  row: DirectoryProcess,
  main: ThreadImage,
  signal: number,
  sent: ClaimedQueuedValue,
  preSwept: readonly number[],
): GuestSignalOutcome {
  const root = image.root
  const logicalPid = row.processIdentity.pid
  const members = directoryLogicalMembers(root.directory, logicalPid)
  if (stopsByDefault(signal)) discardLogicalPending(root, [Signal.SIGCONT], members)
  const action = queueJobControlForMain(image, row, signal, sent)
  if (action === QueuedValueAction.REFUSED)
    return deliverToCallerRow(image, row, signal, sent, preSwept)
  if (signal === Signal.SIGCONT) {
    const handled = action === QueuedValueAction.HANDLED ? main.key : undefined
    continueForThread(root, logicalPid, members, handled)
  } else {
    wakeDirectory(root.directory)
  }
  return { pids: withPid(preSwept, row.pid), fatalPids: preSwept, signal }
}

/**
 * Run a delivery's process-wide default action, or wake the thread for `caught`, the signal the
 * send left pending, unblocked and caught on it. The thread is woken whatever its hint was: a
 * lower signal may replace the hint, and a wait that ran no handler sleeps on with a set hint.
 */
function actOnDelivery(
  root: OwnerRoot,
  row: DirectoryProcess,
  thread: SignalThread,
  delivery: ThreadDelivery,
  caught: number,
  preSwept: readonly number[],
): GuestSignalOutcome {
  if (delivery.fatal) {
    const fatalPids = terminateForDelivery(root, row, delivery.fatal, preSwept)
    return { pids: fatalPids, fatalPids, signal: delivery.fatal }
  }
  if (delivery.stop) {
    stopForDelivery(root, row, delivery.stop)
    return { pids: withPid(preSwept, row.pid), fatalPids: preSwept, signal: delivery.stop }
  }
  if (caught === 0) return sweptOnly(preSwept)
  // The owner wrote the hint before this wake and the notice that follows it.
  wakeParkWord(thread.park)
  wakeDirectory(root.directory)
  return { pids: withPid(preSwept, row.pid), fatalPids: preSwept, signal: caught }
}

/**
 * Guest `SIGNAL_MASK` from a shared secondary: reads or changes the thread's own mask and returns
 * the previous one. Pending signals the change unblocks are delivered in the same turn, and the
 * process's shared signals are routed again: one the caller now leaves unblocked may become its,
 * and one it now blocks moves to the next receiver. A caught one sets the hint, which the
 * caller's own dispatch takes on return.
 */
export function serveThreadSignalMask(
  image: ThreadSignalImage,
  how: number,
  set: bigint | undefined,
): GuestMaskOutcome {
  checkImageCaller(image)
  const record = image.threadSignals
  const previous = record.mask
  if (set === undefined) return { result: 0, previous, fatalPids: [], fatalSignal: 0 }
  record.mask = changedMask(previous, how, set)
  const row = directoryState(image.handle)
  const protectedInit = isProtectedInit(image.root, row.processIdentity.pid)
  const store = pendingStore(image.root)
  const delivery = deliverThreadSignals(
    store,
    ownTarget(image),
    row.signals.signalState,
    protectedInit,
  )
  if (delivery.fatal) {
    const fatalPids = terminateForDelivery(image.root, row, delivery.fatal, [])
    return { result: 0, previous, fatalPids, fatalSignal: delivery.fatal }
  }
  if (delivery.stop) stopForDelivery(image.root, row, delivery.stop)
  routeProcessSignals(image.root, row)
  return { result: 0, previous, fatalPids: [], fatalSignal: 0 }
}

/** Guest `signal_pending` from a shared secondary: (its set ∪ the process's) ∩ its mask. */
function serveThreadSignalPending(image: ThreadSignalImage): bigint {
  checkImageCaller(image)
  const store = pendingStore(image.root)
  const shared = sharedPendingSignals(directoryState(image.handle), store)
  return threadPendingSignals(store, ownTarget(image), shared)
}

/**
 * Guest `THREAD_SIGNAL_WAIT` from a shared secondary, its `sigtimedwait` claim: take the lowest
 * catchable signal of `set` pending on the thread, or else on the process (never the main
 * image's own `thread_kill`), whatever the masks and dispositions, as Linux's `dequeue_signal`
 * takes the private set first. Every hint is rewritten after a take. Nothing pending: none.
 */
function serveThreadSignalWait(
  image: ThreadSignalImage,
  set: bigint,
): ThreadSignalWaitClaim | undefined {
  checkImageCaller(image)
  const root = image.root
  const store = pendingStore(root)
  const row = directoryState(image.handle)
  const wanted = set & CATCHABLE_SIGNALS_MASK
  const own = store.threadPending(image.key) & wanted
  const claim =
    own === 0n
      ? takeLowestShared(store, row, sharedPendingSignals(row, store) & wanted)
      : takeOwnSignal(store, image.key, lowestSignal(own))
  if (claim) routeProcessSignals(root, row)
  return claim
}

function takeOwnSignal(
  store: PendingSignals,
  key: number,
  signal: number,
): ThreadSignalWaitClaim | undefined {
  const info = store.takeThread(key, signal)
  return info ? { signal, info } : undefined
}

/** The lowest of `candidates` still pending on the process; a racing main claim may take one. */
function takeLowestShared(
  store: PendingSignals,
  row: DirectoryProcess,
  candidates: bigint,
): ThreadSignalWaitClaim | undefined {
  for (let rest = candidates; rest !== 0n;) {
    const signal = lowestSignal(rest)
    rest &= ~signalBit(signal)
    const info = takeSharedSignal(store, row, signal)
    if (info) return { signal, info }
  }
  return undefined
}

/** The thread requests one owner turn answers without waiting: all but a spawn and a kill. */
export type ThreadRequestFrame = Extract<
  DecodedThreadOwnerRequest,
  {
    readonly kind:
      | typeof ThreadOwnerRequestKind.THREAD_ID_OF
      | typeof ThreadOwnerRequestKind.THREAD_EXIT
      | typeof ThreadOwnerRequestKind.THREAD_SIGNAL_PENDING
      | typeof ThreadOwnerRequestKind.THREAD_SIGNAL_WAIT
  }
>

/** What the requests need from the owner that serves them. */
export interface ThreadRequestHost {
  /** Whether `image` is its process's current, unexited image. */
  isImageCurrent(image: OwnerImage): boolean
  /** Tell the page that image `key` is leaving; false once the owner can no longer reach it. */
  threadExiting(key: number): boolean
}

export interface ThreadRequestReply {
  readonly result: number
  readonly replyPayload?: Uint8Array
}

const EMPTY_SIGNAL_WAIT_REPLY = new Uint8Array(0)

/** Serve one of `ThreadRequestFrame`'s requests for `image`. */
export function serveThreadRequest(
  host: ThreadRequestHost,
  image: OwnerImage,
  frame: ThreadRequestFrame,
): ThreadRequestReply {
  switch (frame.kind) {
    case ThreadOwnerRequestKind.THREAD_ID_OF:
      return { result: threadIdOf(host, image, frame.selector) }
    case ThreadOwnerRequestKind.THREAD_EXIT:
      return { result: threadExit(host, image) }
    case ThreadOwnerRequestKind.THREAD_SIGNAL_PENDING:
      return {
        result: 0,
        replyPayload: encodeSignalSetReply(serveThreadSignalPending(threadImage(image))),
      }
    case ThreadOwnerRequestKind.THREAD_SIGNAL_WAIT: {
      const claim = serveThreadSignalWait(threadImage(image), frame.set)
      if (!claim) return { result: 0, replyPayload: EMPTY_SIGNAL_WAIT_REPLY }
      return { result: 1, replyPayload: encodeThreadSignalWaitReply(claim) }
    }
  }
}

function threadImage(image: OwnerImage): ThreadSignalImage {
  if (!hasThreadSignals(image)) throw new ProcessError(ProcessErrno.INVAL, "not a thread")
  return image
}

/**
 * `thread_id_of`: the public task of a local thread in the caller's current thread set, in this
 * turn. It reads only: no wait on the target, sweep, reservation or permit change.
 */
function threadIdOf(host: ThreadRequestHost, image: OwnerImage, selector: number): number {
  const threads = image.root.threads
  if (!threads) return -ENOSYS
  if (selector < MAIN_THREAD_ID || selector >= THREAD_ID_LIMIT) return -ProcessErrno.INVAL
  if (!host.isImageCurrent(image)) return -ProcessErrno.SRCH
  return threads.publicTaskId(image, selector)
}

/**
 * `thread_exit`: the caller's secondary frees its place in this turn, and the page hears that
 * its image is leaving before any launch the joiner's next spawn asks for.
 */
function threadExit(host: ThreadRequestHost, image: OwnerImage): number {
  const result = announceThreadExit(image, host.isImageCurrent(image))
  if (result !== 0) return result
  // An exited thread takes no shared signal: what it was routed moves to the next receiver.
  routeRowSignals(image.root, image.handle.pid)
  if (!host.threadExiting(image.key)) throw new OwnerFaulted()
  return 0
}
