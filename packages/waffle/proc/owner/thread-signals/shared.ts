import { unpackSigchldInfo } from "../../directory/admission.js"
import { isProtectedInit } from "../../directory/boot-state.js"
import { type directoryState, isCollectedProcess, wakeDirectory } from "../../directory.js"
import {
  pendingDeliveries,
  PendingSource,
  signalBit,
  takeMaskedPendingSignalWithInfo,
  wakeParkWord,
} from "../../signals.js"
import { Signal } from "../../types.js"
import type { OwnerRoot } from "../spawn.ts"
import type { SignalThread } from "../threads.ts"
import { type ClaimedSignalInfo, SiCode } from "../timer-codec.js"
import {
  claimThreadSignal,
  lowestSignal,
  routeSharedSignals,
  sharedDefaultActions,
  type SignalTarget,
  ThreadSignalFate,
} from "./pending.ts"
import type { PendingSignals } from "./store.ts"

type DirectoryProcess = ReturnType<typeof directoryState>

/**
 * The process's shared pending signals, whatever their dispositions or the main thread's mask:
 * every waitable standard delivery in its cells, and every waitable queued one the store holds for
 * the process. The main thread's own are not among them.
 */
export function sharedPendingSignals(row: DirectoryProcess, store: PendingSignals): bigint {
  const { standard, queued } = pendingDeliveries(row.signals.signalState)
  if (queued === 0n) return standard
  return standard | (queued & store.sharedPending(row.processIdentity.pid))
}

/** The siginfo a standard delivery implies: `kill`'s `SI_USER`, or the child's for `SIGCHLD`. */
function standardInfo(signal: number, sigchldInfoWord: bigint): ClaimedSignalInfo {
  if (signal !== Signal.SIGCHLD) return { code: SiCode.SI_USER, pid: 0, uid: 0, value: 0 }
  const { code, pid, status } = unpackSigchldInfo(sigchldInfoWord)
  if (code === SiCode.SI_USER) return { code, pid, uid: 0, value: 0 }
  return { code, pid, status }
}

/**
 * Take shared `signal` from the process for a secondary, whatever the main image's mask: a
 * standard delivery through the same CAS the main image's claim uses, so a racing main claim
 * wins or loses it cleanly, or else the oldest the store holds for the process. Nothing when it
 * is gone or is the main thread's own.
 */
export function takeSharedSignal(
  store: PendingSignals,
  row: DirectoryProcess,
  signal: number,
): ClaimedSignalInfo | undefined {
  const transport = row.signals
  const sigchldInfo = signal === Signal.SIGCHLD ? transport.sigchldInfo : undefined
  const taken = takeMaskedPendingSignalWithInfo(
    transport.signalState,
    signalBit(signal),
    transport.interrupt,
    sigchldInfo,
  )
  if (taken.signal === 0) return undefined
  if (taken.source === PendingSource.STANDARD) return standardInfo(signal, taken.sigchldInfoWord)
  return store.claimShared(row, signal) ?? undefined
}

/**
 * Route `row`'s shared signals to its secondaries. Signals no handler catches act first, once a
 * secondary leaves them unblocked (`actOnSharedDefaults`). Each caught signal goes to its receiver
 * (`routeSharedSignals`), every hint is rewritten, and each thread that gained one is woken: its park word, the root directory's wake word, and a notice to the page
 * (`onSignalRouted`), since only the page ends a supervised memory wait. `published` names a
 * signal just made pending; its receiver is woken even when it already held it, since a wait
 * that ran no handler sleeps on with its hint set. A publication the process blocks already
 * wakes every image of the process, so a secondary in `sigtimedwait` sees it.
 */
export function routeProcessSignals(root: OwnerRoot, row: DirectoryProcess, published = 0): void {
  const store = root.pendingSignals
  const threads = root.threads?.signalThreads(row.pid)
  if (!store || !threads || threads.length === 0) return
  if (actOnSharedDefaults(root, row, store, threads)) return
  const shared = sharedPendingSignals(row, store)
  const woken: SignalThread[] = routeSharedSignals(store, threads, row.signals.signalState, shared)
  const receiver = published === 0 ? undefined : receiverOf(threads, published)
  if (receiver && !woken.includes(receiver)) woken.push(receiver)
  for (const thread of woken) wakeParkWord(thread.park)
  if (woken.length === 0) return
  wakeDirectory(root.directory)
  root.onSignalRouted?.(row.pid, lowestSignal(woken[0]!.signals.routed))
}

/**
 * Act on the shared signals the main image blocks but a secondary does not, when no handler
 * catches them (`sharedDefaultActions`), as Linux's `get_signal` does on the thread that takes
 * them: an ignored one is dropped, and a default ends or stops the process. Each is taken through
 * the CAS the main image's claim uses, so a racing `sigtimedwait` on the main image wins or loses
 * it cleanly. A stopped process takes none: they wait for `SIGCONT`, which routes again. Returns
 * true when the process is ending, so nothing is left to route.
 */
function actOnSharedDefaults(
  root: OwnerRoot,
  row: DirectoryProcess,
  store: PendingSignals,
  threads: readonly SignalThread[],
): boolean {
  if (!root.runSharedDefault) return false
  const { pid } = row.processIdentity
  const shared = sharedPendingSignals(row, store)
  const protectedInit = isProtectedInit(root, pid)
  const actions = sharedDefaultActions(threads, row.signals.signalState, shared, protectedInit)
  for (const action of actions) {
    if (root.jobControl.logicalStops.has(pid)) return false
    if (!takeSharedSignal(store, row, action.signal)) continue
    if (action.fate === ThreadSignalFate.DISCARD) {
      dropSharedSignal(store, row, action.signal)
      continue
    }
    root.runSharedDefault(row, action)
    if (action.fate === ThreadSignalFate.TERMINATE) return true
    // An orphaned process group suppressed the stop: the signal acted, so no delivery of it stays.
    if (!root.jobControl.logicalStops.has(pid)) dropSharedSignal(store, row, action.signal)
  }
  return false
}

/** Take every remaining delivery of a shared `signal` that does nothing: several may be queued. */
function dropSharedSignal(store: PendingSignals, row: DirectoryProcess, signal: number): void {
  while (takeSharedSignal(store, row, signal)) continue
}

function receiverOf(threads: readonly SignalThread[], signal: number): SignalThread | undefined {
  const bit = signalBit(signal)
  return threads.find((thread) => (thread.signals.routed & bit) !== 0n)
}

/**
 * Route row `pid`'s shared signals after an owner turn changed them without a loaded row: a
 * publication (`onSignalPublished`), or a thread that exited or retired. A process with no
 * thread set, or a row already collected, has nothing to route.
 */
export function routeRowSignals(root: OwnerRoot, pid: number, published = 0): void {
  const row = root.threads?.signalRow(pid)
  if (!row) return
  try {
    routeProcessSignals(root, row, published)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
  }
}

/**
 * `claim_signal` on a secondary, for the signal its hint named (`claimThreadSignal`). Routing runs
 * first, since the main image claims and blocks in the cells without an owner turn, and again
 * after, so every hint drops what the claim took.
 */
export function claimRoutedSignal(
  root: OwnerRoot,
  store: PendingSignals,
  thread: SignalTarget,
  row: DirectoryProcess,
  signal: number,
): ClaimedSignalInfo | undefined {
  routeProcessSignals(root, row)
  const take = (shared: number) => takeSharedSignal(store, row, shared)
  const sent = claimThreadSignal(store, thread, row.signals.signalState, signal, take)
  routeProcessSignals(root, row)
  return sent
}
