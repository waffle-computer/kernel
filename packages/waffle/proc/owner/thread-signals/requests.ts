import {
  ArbiterState,
  MAIN_THREAD_ID,
  readArbiter,
  THREAD_ID_LIMIT,
} from "../../directory/arbiter.js"
import { isProtectedInit } from "../../directory/boot-state.js"
import { directoryLogicalMembers, directoryState, wakeDirectory } from "../../directory.js"
import {
  checkedSignalNumber,
  isCatchableSignal,
  stopsByDefault,
  wakeParkWord,
} from "../../signals.js"
import { ProcessErrno, ProcessError, Signal } from "../../types.js"
import {
  checkImageCaller,
  checkSignalCaller,
  deliverToCallerRow,
  type GuestSignalOutcome,
} from "../signals.ts"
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
  type SignalTarget,
  threadPendingSignals,
  type ThreadDelivery,
  type ThreadSignals,
} from "./pending.ts"
import { isSignalThread, type OwnerThreads, type SignalThread } from "../threads.ts"
import { SiCode } from "../timer-codec.js"
import type { OwnerTimerStore } from "../timers.ts"

type DirectoryProcess = ReturnType<typeof directoryState>

/** A shared secondary of a process row, the only image with its own mask and pending set. */
export type ThreadSignalImage = OwnerImage & { readonly threadSignals: ThreadSignals }

export function hasThreadSignals(image: OwnerImage): image is ThreadSignalImage {
  return image.threadSignals !== undefined
}

/** The owner's queued-siginfo store, which holds every secondary's pending signals. */
function threadStore(root: OwnerRoot): OwnerTimerStore {
  if (!root.timers) throw new ProcessError(ProcessErrno.NOTSUP, "timer subsystem unavailable")
  return root.timers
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
 * that selected exit or sealed an exec takes nothing. To the main image it is process delivery to
 * the caller's own row, and `SIGKILL` and `SIGSTOP` act process-wide wherever they are sent. Any
 * other signal follows Linux's order on the target secondary (`sendToThread`).
 */
export function serveThreadKill(
  image: OwnerImage,
  selector: number,
  signal: number,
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
  if (target.tid === MAIN_THREAD_ID || !isCatchableSignal(sig))
    return deliverToCallerRow(image, row, sig, preSwept)
  // A member's thread has no mask of its own and blocks every catchable signal for good.
  if (!isSignalThread(target)) return sweptOnly(preSwept)
  return sendToThread(image, row, target, sig, preSwept)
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
  preSwept: readonly number[],
): GuestSignalOutcome {
  const root = image.root
  const store = threadStore(root)
  const logicalPid = row.processIdentity.pid
  const cells = row.signals.signalState
  const protectedInit = isProtectedInit(root, logicalPid)
  const members = directoryLogicalMembers(root.directory, logicalPid)
  if (stopsByDefault(signal)) discardLogicalPending(root, logicalPid, [Signal.SIGCONT], members)
  if (!ignoredAtSend(target.signals, cells, signal, protectedInit)) {
    const sent = { code: SiCode.SI_TKILL, pid: logicalPid, uid: image.caller.uid, value: 0 }
    store.queueThreadSignal(target.key, signal, sent)
  }
  const delivery = deliverThreadSignals(store, target, cells, protectedInit)
  const caught = deliverableThreadSignal(store, target, signal)
  if (signal === Signal.SIGCONT)
    continueForThread(root, logicalPid, members, caught ? target.key : undefined)
  return actOnDelivery(root, row, target, delivery, caught ? signal : 0, preSwept)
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
 * the previous one. Pending signals the change unblocks are delivered in the same turn; a caught
 * one sets the hint, which the caller's own dispatch takes on return.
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
  const store = threadStore(image.root)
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
  return { result: 0, previous, fatalPids: [], fatalSignal: 0 }
}

/** Guest `signal_pending` from a shared secondary: (its set ∪ the process's) ∩ its mask. */
export function serveThreadSignalPending(image: ThreadSignalImage): bigint {
  checkImageCaller(image)
  const cells = directoryState(image.handle).signals.signalState
  return threadPendingSignals(threadStore(image.root), ownTarget(image), cells)
}
