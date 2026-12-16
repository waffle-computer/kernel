import { ArbiterState, MAIN_THREAD_ID, readArbiter } from "../directory/arbiter.js"
import { isProtectedInit } from "../directory/boot-state.js"
import { directoryLogicalMembers, directoryState, wakeDirectory } from "../directory.js"
import {
  checkedSignalNumber,
  isCatchableSignal,
  signalBit,
  stopsByDefault,
  wakeParkWord,
} from "../signals.js"
import { Signal } from "../types.js"
import {
  checkImageCaller,
  checkSignalCaller,
  deliverToCallerRow,
  type GuestSignalOutcome,
} from "./signals.ts"
import type { OwnerImage, OwnerRoot } from "./spawn.ts"
import {
  continueForThread,
  discardLogicalPending,
  stopForDelivery,
  terminateForDelivery,
} from "./stop.ts"
import {
  changedMask,
  claimThreadSignal,
  deliverThreadSignals,
  ignoredAtSend,
  threadPendingSignals,
  type ThreadDelivery,
  type ThreadSignals,
} from "./thread-signals.ts"
import { isSignalThread, type OwnerThreads, type SignalThread } from "./threads.ts"

type DirectoryProcess = ReturnType<typeof directoryState>

/** A shared secondary of a process row, the only image with its own mask and pending set. */
export type ThreadSignalImage = OwnerImage & { readonly threadSignals: ThreadSignals }

export function hasThreadSignals(image: OwnerImage): image is ThreadSignalImage {
  return image.threadSignals !== undefined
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
  threads: OwnerThreads,
  selector: number,
  signal: number,
): GuestSignalOutcome {
  const sig = signal === 0 ? 0 : checkedSignalNumber(signal)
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
  return sendToThread(image.root, row, target, sig, preSwept)
}

/**
 * Linux's `prepare_signal`, `sig_ignored` and `complete_signal` for one secondary. The send-time
 * effects apply whatever the mask or disposition: a stop signal discards pending `SIGCONT` from
 * the process and every thread, and `SIGCONT` resumes the process and discards pending stops. A
 * signal ignored at send is dropped; any other joins the thread's set and is delivered at once if
 * its mask leaves it unblocked.
 */
function sendToThread(
  root: OwnerRoot,
  row: DirectoryProcess,
  target: SignalThread,
  signal: number,
  preSwept: readonly number[],
): GuestSignalOutcome {
  const logicalPid = row.processIdentity.pid
  const record = target.signals
  const cells = row.signals.signalState
  const protectedInit = isProtectedInit(root, logicalPid)
  const members = directoryLogicalMembers(root.directory, logicalPid)
  if (stopsByDefault(signal)) discardLogicalPending(root, logicalPid, [Signal.SIGCONT], members)
  if (!ignoredAtSend(record, cells, signal, protectedInit)) record.pending |= signalBit(signal)
  const delivery = deliverThreadSignals(record, cells, protectedInit)
  if (signal === Signal.SIGCONT) {
    const handled = (record.pending & ~record.mask & signalBit(signal)) !== 0n
    continueForThread(root, logicalPid, members, handled ? target.key : undefined)
  }
  return actOnDelivery(root, row, target, delivery, signal, preSwept)
}

/** Run a delivery's process-wide default action, or wake the thread for its caught signal. */
function actOnDelivery(
  root: OwnerRoot,
  row: DirectoryProcess,
  thread: SignalThread,
  delivery: ThreadDelivery,
  signal: number,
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
  if (!delivery.armed) return sweptOnly(preSwept)
  // The owner wrote the hint before this wake and the notice that follows it.
  wakeParkWord(thread.park)
  wakeDirectory(root.directory)
  return { pids: withPid(preSwept, row.pid), fatalPids: preSwept, signal }
}

/** The result of a secondary's own `signal_mask`. */
export interface ThreadMaskOutcome {
  readonly previous: bigint
  readonly fatalPids: readonly number[]
  readonly fatalSignal: number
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
): ThreadMaskOutcome {
  checkImageCaller(image)
  const record = image.threadSignals
  const previous = record.mask
  if (set === undefined) return { previous, fatalPids: [], fatalSignal: 0 }
  record.mask = changedMask(previous, how, set)
  const row = directoryState(image.handle)
  const protectedInit = isProtectedInit(image.root, row.processIdentity.pid)
  const delivery = deliverThreadSignals(record, row.signals.signalState, protectedInit)
  if (delivery.fatal) {
    const fatalPids = terminateForDelivery(image.root, row, delivery.fatal, [])
    return { previous, fatalPids, fatalSignal: delivery.fatal }
  }
  if (delivery.stop) stopForDelivery(image.root, row, delivery.stop)
  return { previous, fatalPids: [], fatalSignal: 0 }
}

/**
 * Guest `claim_signal` from a shared secondary: the lowest signal pending on the thread, unblocked
 * and caught, removed from its set, or 0. It never claims a process signal.
 */
export function serveThreadSignalClaim(image: ThreadSignalImage): number {
  checkImageCaller(image)
  return claimThreadSignal(image.threadSignals, directoryState(image.handle).signals.signalState)
}

/** Guest `signal_pending` from a shared secondary: (its set ∪ the process's) ∩ its mask. */
export function serveThreadSignalPending(image: ThreadSignalImage): bigint {
  checkImageCaller(image)
  const cells = directoryState(image.handle).signals.signalState
  return threadPendingSignals(image.threadSignals, cells)
}
