import { ENOSYS } from "../../core/control/errno.js"
import { controlCas, controlLoad, controlStore } from "../control.js"
import {
  directoryHasProcessSibling,
  directoryState,
  isCollectedProcess,
  type DirectoryHandle,
} from "../directory.js"
import { MAX_PROCESS_THREADS } from "../../core/control/thread-limits.js"
import { directoryRow, NO_THREAD } from "../directory/admission.js"
import { cpuAccount, handOverThreadCpuTime } from "../directory/cpu-time.js"
import {
  ArbiterState,
  readArbiter,
  releaseArbiterExecing,
  claimArbiterExecing,
  epochAdmits,
  MAIN_THREAD_ID,
  THREAD_ID_LIMIT,
} from "../directory/arbiter.js"
import { atomicsLoad, atomicsStore, objectFreeze } from "../intrinsics.ts"
import { cannotCopy, ThreadCopy } from "./continuation/thread-copy.js"
import {
  COPY_CONTROL_BYTES,
  NO_THREAD_SIGNAL,
  ParkLaneWord,
  PermitState,
} from "../../core/control/park-lane.js"
import { fenceSignalClaims, JOB_STOP_ACK_FUTEX, wakeParkWord } from "../signals.js"
import { ProcessErrno, ProcessError } from "../types.js"
import { createThreadSignals, type ThreadSignals } from "./thread-signals/pending.ts"
import type { PendingSignals } from "./thread-signals/store.ts"

type DirectoryProcess = ReturnType<typeof directoryState>

export const ThreadImagePhase = objectFreeze({
  /** Permit `PENDING`: no guest instruction has run; teardown can still refuse it. */
  STARTING: "starting",
  /** Permit `GRANTED`: in the stop quorum and teardown's join set until its stop witness. */
  GRANTED: "granted",
  /** Permit `REVOKED`: the Worker returns without running guest code. */
  REVOKED: "revoked",
} as const)
export type ThreadImagePhase = (typeof ThreadImagePhase)[keyof typeof ThreadImagePhase]

export interface ThreadImage {
  readonly tid: number
  /** The public task id is unique across processes and execs. The Wasm tid is local. */
  task?: { readonly id: number; readonly index: number }
  readonly key: number
  /** The process incarnation's image generation the image belongs to. */
  readonly epoch: number
  phase: ThreadImagePhase
  /** The page retired the image: it reports no more readiness but stays in the stop quorum. */
  retired: boolean
  /**
   * The thread announced its exit (`thread_exit`): it no longer counts against the thread cap,
   * publishes no task and takes no signal. Like a retired image it stays in the stop quorum, the
   * copy fence and fork's sibling check until its stop witness.
   */
  exited: boolean
  /** Park-lane views, dropped on retirement: the owner stops mapping the lane before it acks. */
  copy?: Int32Array
  entryPending?: boolean
  permit?: Int32Array
  park?: Int32Array
  /** The image's own job-stop acknowledgement word in its park lane (quorum data). */
  ack?: Int32Array
  /** A shared secondary's own mask and pending set; absent on main images and members' threads. */
  readonly signals?: ThreadSignals
}

/** A shared secondary of a process row: the only image with its own mask and pending set. */
export type SignalThread = ThreadImage & { readonly signals: ThreadSignals }

export function isSignalThread(image: ThreadImage): image is SignalThread {
  return image.signals !== undefined
}

/**
 * A thread id the owner admitted before the page bound an image to it. The owner matches it by
 * identity, so a bind or drop must pass this very object back, never a copy rebuilt from its
 * fields: an exec's successor reuses the same `(pid, tid)`.
 */
export interface ThreadReservation {
  readonly pid: number
  readonly tid: number
  readonly epoch: number
}

interface ProcessThreadSet {
  readonly handle: DirectoryHandle
  readonly logicalPid: number
  readonly epoch: number
  mainImage?: number
  nextTid: number
  /** Every registered image of the row, across an exec overlap, keyed by owner image key. */
  readonly images: Map<number, ThreadImage>
  /**
   * The current epoch's admitted reservations not yet bound to an image. A reservation is its own
   * identity: an exec's successor restarts thread ids, so a stale one never matches by id.
   */
  readonly reserved: Set<ThreadReservation>
}

export interface ThreadImageRegistration {
  readonly key: number
  readonly handle: DirectoryHandle
  readonly generation: number
  readonly parkLane: SharedArrayBuffer
  readonly copyControl?: SharedArrayBuffer
  /** The row the registering turn already loaded, if any. */
  readonly row?: DirectoryProcess
}

/** What the page binds to a reservation: the image's owner key and private park lane. */
export interface ThreadAdmission {
  readonly key: number
  readonly parkLane: SharedArrayBuffer
  readonly copyControl?: SharedArrayBuffer
}

/** An image asking about its own thread set: its owner key and the row incarnation it runs in. */
export interface ThreadCaller {
  readonly key: number
  readonly handle: DirectoryHandle
  readonly generation: number
}

/** How an owner record of an image keeps its end: the page retired it, or its thread announced. */
export interface ImageLife {
  readonly retired: boolean
  /** The thread announced its exit (`thread_exit`); only a secondary can. */
  readonly exited: boolean
}

/** The image can still make requests and take signals: it neither retired nor announced its exit. */
export function liveImage(image: ImageLife): boolean {
  return !image.retired && !image.exited
}

/** The owner record of an image announcing `thread_exit`, with its process's thread and signal stores. */
export interface ExitingImage extends ThreadCaller {
  exited: boolean
  readonly lane?: { chargeUsage?: () => void }
  readonly root: {
    readonly threads?: OwnerThreads
    readonly pendingSignals?: Pick<PendingSignals, "dropThread">
  }
}

/**
 * Serve `thread_exit` for `image`, `current` when its row and generation still admit it. The thread
 * frees its place, folds its secondary CPU slot, and ends its signal life in this turn, as at
 * retirement: nothing pending on it is delivered later. Returns the guest's result.
 */
export function announceThreadExit(image: ExitingImage, current: boolean): number {
  const threads = image.root.threads
  if (!threads) return -ENOSYS
  if (!current || !threads.threadExit(image)) return -ProcessErrno.SRCH
  image.lane?.chargeUsage?.()
  if (image.lane) image.lane.chargeUsage = undefined
  image.exited = true
  image.root.pendingSignals?.dropThread(image.key)
  return 0
}

/** The root assigns public task ids and owns the process's job-stop state. */
export interface ThreadGate {
  allocateTaskId(): number
  jobStopped(logicalPid: number): boolean
  /** Secondary threads the process may run under its `RLIMIT_NPROC`. Absent: `MAX_PROCESS_THREADS`. */
  threadLimit?(logicalPid: number): number
  armCopyTimeout?(expire: () => void): () => void
  /** Hold the image's settlement even if its physical stop arrives before retirement. */
  holdForCopy?(key: number, released: Promise<void>): void
  /** A secondary of row `pid` was granted its start: it may now take the process's signals. */
  granted?(pid: number): void
}

function laneWord(lane: SharedArrayBuffer | undefined, index: number): Int32Array | undefined {
  if (!lane || lane.byteLength < (index + 1) * Int32Array.BYTES_PER_ELEMENT) return undefined
  return new Int32Array(lane, index * Int32Array.BYTES_PER_ELEMENT, 1)
}

/** Refuse the start of an image the owner never joined (its root or registration is gone). */
export function refuseStartPermit(parkLane: SharedArrayBuffer | undefined): void {
  const permit = laneWord(parkLane, ParkLaneWord.PERMIT)
  if (!permit) return
  atomicsStore(permit, 0, PermitState.REVOKED)
  wakeParkWord(laneWord(parkLane, ParkLaneWord.PARK))
}

function liveRow(handle: DirectoryHandle): DirectoryProcess | undefined {
  try {
    return directoryState(handle)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return undefined
  }
}

/** Whether the row still admits images of `epoch`: unsealed, not exiting, not superseded. */
function epochOpen(row: DirectoryProcess | undefined, epoch: number): boolean {
  if (!row) return false
  try {
    return epochAdmits(row.signals.arbiter, row.imageAdmission, epoch)
  } catch (error) {
    if (!isCollectedProcess(error)) throw error
    return false
  }
}

function sameRow(a: DirectoryHandle, b: DirectoryHandle): boolean {
  return a.directory === b.directory && a.slot === b.slot && a.pid === b.pid
}

/** Neither retired nor announced its exit: the image can still run guest code. */

const noBinding = () => new ProcessError(ProcessErrno.SRCH, "no live thread with that local ID")

function writePermit(image: ThreadImage, state: number, phase: ThreadImagePhase): void {
  image.phase = phase
  if (image.permit) atomicsStore(image.permit, 0, state)
  wakeParkWord(image.park)
}

function acked(ack: Int32Array | undefined, token: number): boolean {
  if (!ack) return false
  const value = atomicsLoad(ack, 0)
  return value === token || value === JOB_STOP_ACK_FUTEX
}

/** Open only the successor epoch, in the same turn that admits its main image. */
export function installExecGeneration(row: DirectoryProcess, generation: number): boolean {
  const arbiter = row.signals.arbiter
  const winner = readArbiter(arbiter)
  if (winner.kind !== ArbiterState.EXECING) return false
  const sealed = -(generation - 1)
  if (controlCas(row.imageAdmission, 0, sealed, generation) !== sealed) return false
  return releaseArbiterExecing(arbiter, winner.tid)
}

/**
 * The process owner's thread membership: per process row, the images of each incarnation,
 * their start permits, the main image, and tid allocation. Every method runs in an owner turn.
 * A permit is the image's private park-lane word (`park-lane.ts`): only these turns write it,
 * and the Worker runs no guest code unless it reads `GRANTED` and then finds its epoch still
 * admitted (`epochAdmits`). An exit or exec seal written from another realm after this owner's
 * check is caught by that second read; a grant it refuses still costs a quorum entry until the
 * image's stop witness.
 */
export class OwnerThreads {
  readonly #processes = new Map<number, ProcessThreadSet>()
  readonly #byKey = new Map<number, ProcessThreadSet>()
  readonly #copies = new Map<ProcessThreadSet, ThreadCopy>()

  constructor(private readonly gate: ThreadGate) {}

  /**
   * The caller has handed off CAPTURED. Hold write admission until the copy or its
   * cancellation has settled. Only this owner's current, granted caller is excluded.
   */
  async withCopyFence<T>(
    caller: ThreadCaller,
    id: number,
    signal: AbortSignal,
    copy: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    signal.throwIfAborted()
    const set = this.#byKey.get(caller.key)
    if (
      !set ||
      this.#copies.has(set) ||
      !sameRow(set.handle, caller.handle) ||
      set.epoch !== caller.generation
    )
      throw cannotCopy()
    const current = set.images.get(caller.key)
    const main = this.mainImage(set.handle.pid)
    const row = liveRow(set.handle)
    if (
      !current?.copy ||
      !main?.copy ||
      !row ||
      !epochOpen(row, set.epoch) ||
      this.#boundTask(set, current, row) === undefined ||
      this.#boundTask(set, main, row) === undefined
    )
      throw cannotCopy()

    const fence = new ThreadCopy(id, caller.key)
    this.#copies.set(set, fence)
    let result: T
    let accepted: boolean
    try {
      this.#pauseWriters(set, fence)
      const validate = () => {
        signal.throwIfAborted()
        if (!epochOpen(liveRow(set.handle), set.epoch)) throw cannotCopy()
      }
      result = await fence.run(
        main.copy,
        signal,
        (cancel) => {
          validate()
          return copy(cancel)
        },
        this.gate.armCopyTimeout,
      )
      validate()
    } finally {
      this.#copies.delete(set)
      accepted = fence.release()
      if (this.#processes.get(set.handle.pid) === set) this.settlePermits(set.handle.pid)
    }
    if (!accepted) throw cannotCopy()
    return result
  }

  #pauseWriters(set: ProcessThreadSet, fence: ThreadCopy): void {
    for (const image of set.images.values()) {
      if (image.epoch !== set.epoch || image.phase !== ThreadImagePhase.GRANTED) continue
      if (image.retired) {
        fence.retirePeer(image.key)
        continue
      }
      const released =
        image.key === fence.caller
          ? fence.released
          : fence.request(image.key, image.copy, image.park)
      this.gate.holdForCopy?.(image.key, released)
    }
  }

  reconcileCopies(): void {
    if (!this.#copies.size) return
    for (const [set, fence] of this.#copies) {
      if (epochOpen(liveRow(set.handle), set.epoch)) fence.reconcile()
      else fence.cancel()
    }
  }

  cancelCopies(): void {
    for (const fence of this.#copies.values()) fence.cancel()
  }

  /**
   * Register the initial image of a process incarnation. It becomes `mainImage` with tid 1,
   * and its permit is decided in this turn. A newer generation starts a new thread set; the
   * predecessor's images stay until their stop witnesses.
   */
  registerMain(registration: ThreadImageRegistration): ThreadImage {
    const row = registration.row ?? liveRow(registration.handle)
    const set = this.#set(registration.handle, registration.generation, row)
    const image = this.#add(set, MAIN_THREAD_ID, registration.generation, registration)
    if (registration.generation === set.epoch) set.mainImage = registration.key
    if (row && controlLoad(row.imageAdmission) === -(registration.generation - 1))
      installExecGeneration(row, registration.generation)
    this.settlePermits(registration.handle.pid, row)
    return image
  }

  /**
   * The owner orders the last logical-member check against new spawns. Only a granted
   * image of this exact incarnation can cross the boundary. The caller supplies no tid.
   * From this turn the process cells hold the caller's mask and pending signals, so a signal
   * sent before the commit meets the mask the new image starts with. `pending` is the set
   * pending on a secondary caller itself. Only the exec that wins leaves its caller's
   * `threadCpuMicros` to the new program, so a sibling that loses the race cannot overwrite it.
   */
  sealExec(
    handle: DirectoryHandle,
    key: number,
    epoch: number,
    pending = 0n,
    threadCpuMicros: number,
  ): void {
    const set = this.#processes.get(handle.pid)
    const caller = set?.images.get(key)
    const row = liveRow(handle)
    if (
      !set ||
      set.handle.slot !== handle.slot ||
      set.epoch !== epoch ||
      !caller ||
      caller.epoch !== epoch ||
      !liveImage(caller) ||
      caller.phase !== ThreadImagePhase.GRANTED ||
      !row ||
      row.processKind !== "process" ||
      !epochOpen(row, epoch)
    )
      throw new ProcessError(ProcessErrno.SRCH, "exec source is no longer running")
    if (directoryHasProcessSibling(handle, row.processIdentity.pid))
      throw new ProcessError(ProcessErrno.NOTSUP, "exec requires a sole process leader")
    // The arbiter first: an image that finds its epoch closed ends, and leaves the process's
    // outcome alone only when the arbiter says why.
    if (!claimArbiterExecing(row.signals.arbiter, caller.tid))
      throw new ProcessError(ProcessErrno.SRCH, "process is exiting")
    // Only an exit followed by the row's collection can make this fail, so nothing is undone.
    if (controlCas(row.imageAdmission, 0, epoch, -epoch) !== epoch)
      throw new ProcessError(ProcessErrno.SRCH, "process has exited")
    handOverThreadCpuTime(
      cpuAccount(directoryRow(handle.directory, handle.slot), handle.pid),
      threadCpuMicros,
    )
    this.#copies.get(set)?.cancel()
    const { signals } = caller
    fenceSignalClaims(row.signals.signalState, signals && { mask: signals.mask, pending })
    set.reserved.clear()
    this.settlePermits(handle.pid, row)
  }

  /**
   * The admission check for a new image of `(handle, epoch)`: the epoch is running and unsealed
   * and the process has room for another thread and another thread id. Throws `EAGAIN`; reserves
   * nothing. An owner-turn function: the decision holds only for the turn that made it.
   */
  threadAdmission(handle: DirectoryHandle, epoch: number): void {
    this.#admissible(handle, epoch)
  }

  /**
   * Admit a secondary thread of the current epoch before the page has built anything for it: the
   * thread id is taken and counts against the cap until `bindThread` gives it an image or the
   * reservation is dropped. Refuses with `EAGAIN` as `threadAdmission` does.
   */
  reserveThread(handle: DirectoryHandle, epoch: number): ThreadReservation {
    const set = this.#admissible(handle, epoch)
    const reservation = { pid: handle.pid, tid: set.nextTid++, epoch }
    set.reserved.add(reservation)
    return reservation
  }

  /**
   * Bind the page's image to a reservation. The image starts `PENDING` and its permit is decided
   * by `grantPermit`. Refuses with `EAGAIN` once the reservation's epoch closed or it was dropped.
   * A thread of a process row starts with `signalMask` and an empty pending set.
   */
  bindThread(
    reservation: ThreadReservation,
    admission: ThreadAdmission,
    signalMask?: bigint,
  ): ThreadImage {
    const set = this.#processes.get(reservation.pid)
    if (!set?.reserved.delete(reservation))
      throw new ProcessError(ProcessErrno.AGAIN, "thread reservation was dropped")
    const row = liveRow(set.handle)
    if (!row || !epochOpen(row, reservation.epoch))
      throw new ProcessError(ProcessErrno.AGAIN, "process no longer admits threads")
    const task = laneWord(admission.parkLane, ParkLaneWord.SECONDARY_TASK)
    const hint = laneWord(admission.parkLane, ParkLaneWord.THREAD_SIGNAL)
    if (!task || !hint) throw new ProcessError(ProcessErrno.INVAL, "missing thread park lane")
    const id = this.gate.allocateTaskId()
    const signals = createThreadSignals(signalMask, hint)
    const image = this.#add(set, reservation.tid, reservation.epoch, admission, signals)
    try {
      // Keep this tag even after unpublication. A retiring lane never becomes a main image.
      atomicsStore(task, 0, id)
      const ids = row.threadIds
      for (let index = 0; index < MAX_PROCESS_THREADS; index++) {
        if (!ids.compareExchangeCommitted(index, NO_THREAD, id)) continue
        image.task = { id, index }
        return image
      }
      throw new ProcessError(ProcessErrno.AGAIN, "no free thread slot")
    } catch (error) {
      this.imageStopped(image.key)
      throw error
    }
  }

  /**
   * The public task ID of local thread `selector` in `caller`'s current thread set, as of this
   * owner turn. The caller and the target must both be granted, unretired images of the set's
   * current epoch, and the row must still admit that epoch (an exit or exec seal closes it). A
   * job stop keeps a granted binding. The main image answers with its row's execution ID and a
   * secondary with the task ID it still publishes. Reads only; throws `SRCH`.
   */
  publicTaskId(caller: ThreadCaller, selector: number): number {
    return this.#boundLocal(caller, selector).id
  }

  /**
   * The image of local thread `selector` in `caller`'s current thread set, checked as
   * `publicTaskId` checks it: what `thread_kill` reaches. Throws `SRCH`.
   */
  signalTarget(caller: ThreadCaller, selector: number): ThreadImage {
    return this.#boundLocal(caller, selector).image
  }

  /** The live row of the process whose thread set is keyed `pid`, or none once it is collected. */
  signalRow(pid: number): DirectoryProcess | undefined {
    const set = this.#processes.get(pid)
    return set ? liveRow(set.handle) : undefined
  }

  /**
   * Row `pid`'s current-epoch secondaries that have a signal record, were granted their start
   * and have not exited: the threads that can take a process signal.
   */
  signalThreads(pid: number): SignalThread[] {
    const set = this.#processes.get(pid)
    if (!set) return []
    const threads: SignalThread[] = []
    for (const image of set.images.values()) {
      if (!isSignalThread(image) || !liveImage(image) || image.epoch !== set.epoch) continue
      if (image.phase === ThreadImagePhase.GRANTED) threads.push(image)
    }
    return threads
  }

  #boundLocal(
    caller: ThreadCaller,
    selector: number,
  ): { readonly image: ThreadImage; readonly id: number } {
    const set = this.#byKey.get(caller.key)
    if (!set || !sameRow(set.handle, caller.handle) || set.epoch !== caller.generation)
      throw noBinding()
    const row = liveRow(set.handle)
    if (!row || !epochOpen(row, set.epoch)) throw noBinding()
    if (this.#boundTask(set, set.images.get(caller.key), row) === undefined) throw noBinding()
    const image = this.#local(set, selector)
    const id = this.#boundTask(set, image, row)
    if (!image || id === undefined) throw noBinding()
    return { image, id }
  }

  /** Drop a reservation no image will bind; its thread id is not reused. */
  dropReservation(reservation: ThreadReservation): void {
    this.#processes.get(reservation.pid)?.reserved.delete(reservation)
  }

  /**
   * The caller's thread announced its exit (`thread_exit`). libc does so after it takes the thread
   * list lock and before it wakes a joiner, so the joiner's next spawn finds the place free. Its
   * retirement follows only after a hop through the page. Only a granted, live secondary can
   * announce, once; returns whether it did. Its image keeps its Worker, stop-quorum entry and copy
   * fence until it retires and stops.
   */
  threadExit(caller: ThreadCaller): boolean {
    const set = this.#byKey.get(caller.key)
    const image = set?.images.get(caller.key)
    if (!set || !image || !sameRow(set.handle, caller.handle)) return false
    if (set.epoch !== caller.generation || image.epoch !== caller.generation) return false
    if (
      image.tid === MAIN_THREAD_ID ||
      !liveImage(image) ||
      image.phase !== ThreadImagePhase.GRANTED
    )
      return false
    this.#unpublish(caller.key)
    image.exited = true
    // Its signal life ends as at retirement: the hint names nothing and the owner stops writing it.
    if (image.signals?.hint) controlStore(image.signals.hint, 0, NO_THREAD_SIGNAL)
    if (image.signals) image.signals.hint = undefined
    return true
  }

  /** Decide every `PENDING` permit of row `pid` with `grantPermit`. */
  settlePermits(pid: number, loaded?: DirectoryProcess): void {
    const set = this.#processes.get(pid)
    if (!set) return
    const row = loaded ?? liveRow(set.handle)
    let granted = false
    for (const image of set.images.values()) granted = this.#grantPermit(set, image, row) || granted
    if (granted) this.gate.granted?.(pid)
  }

  /**
   * Decide the permit of image `key` if it is still `PENDING`: granted only while its epoch is
   * running and unsealed and no job stop is in progress or reported; a stop leaves it pending
   * until continue (`settleLogical`); an exit, exec seal or newer epoch revokes it. An owner-turn
   * function: the grant and the arbiter read it rests on happen in one turn.
   */
  grantPermit(key: number, loaded?: DirectoryProcess): void {
    const set = this.#byKey.get(key)
    const image = set?.images.get(key)
    if (!set || !image) return
    if (this.#grantPermit(set, image, loaded ?? liveRow(set.handle)))
      this.gate.granted?.(set.handle.pid)
  }

  /** Decide pending permits of every process of `logicalPid` (after continue or stop cancel). */
  settleLogical(logicalPid: number): void {
    for (const set of Array.from(this.#processes.values()))
      if (set.logicalPid === logicalPid) this.settlePermits(set.handle.pid)
  }

  /**
   * A thread reports that its start section ran. Accepted only from a granted, unretired image
   * of the current epoch; anything else is ignored and never reopens admission.
   */
  ready(key: number, epoch: number): ThreadImage | undefined {
    const set = this.#byKey.get(key)
    const image = set?.images.get(key)
    if (!set || !image || image.retired || image.epoch !== epoch || set.epoch !== epoch)
      return undefined
    if (image.phase !== ThreadImagePhase.GRANTED || !epochOpen(liveRow(set.handle), epoch)) return
    return image
  }

  /**
   * Let a granted thread image enter `wasi_thread_start`, once its spawn caller has its thread id.
   * Its phase stays `GRANTED`: it is still in the stop quorum and teardown's join set.
   */
  enter(image: ThreadImage): void {
    const set = this.#byKey.get(image.key)
    if (!set || image.phase !== ThreadImagePhase.GRANTED || !image.permit) return
    if (this.#copies.has(set) || this.gate.jobStopped(set.logicalPid)) {
      image.entryPending = true
      return
    }
    image.entryPending = false
    atomicsStore(image.permit, 0, PermitState.ENTERED)
    wakeParkWord(image.park)
  }

  /**
   * Refuse a pending permit and drop the image's lane views. The settlement must
   * also join a copy that borrowed the lane before reporting it unmapped. A granted
   * image stays in the stop quorum until its physical stop witness.
   */
  retire(key: number): void {
    const set = this.#byKey.get(key)
    const image = set?.images.get(key)
    if (!image || !set) return
    const fence = this.#writerFence(set, image)
    if (fence && (key === fence.caller || key === set.mainImage)) fence.cancel()
    else fence?.retirePeer(key)
    if (image.phase === ThreadImagePhase.STARTING)
      writePermit(image, PermitState.REVOKED, ThreadImagePhase.REVOKED)
    this.#unpublish(key)
    image.retired = true
    image.permit = undefined
    image.park = undefined
    image.ack = undefined
    image.copy = undefined
    // The owner stops writing the lane; the service drops the pending set from its store.
    if (image.signals) image.signals.hint = undefined
  }

  #writerFence(set: ProcessThreadSet, image: ThreadImage): ThreadCopy | undefined {
    if (image.epoch !== set.epoch || image.phase !== ThreadImagePhase.GRANTED) return
    return this.#copies.get(set)
  }

  /** The image's physical stop witness: it leaves the stop quorum and the thread set. */
  imageStopped(key: number): void {
    const set = this.#byKey.get(key)
    if (!set) return
    const image = set.images.get(key)
    if (image) this.#writerFence(set, image)?.stopped(key)
    this.#unpublish(key)
    this.#byKey.delete(key)
    set.images.delete(key)
    if (set.mainImage === key) set.mainImage = undefined
    if (set.images.size === 0) this.#processes.delete(set.handle.pid)
  }

  /**
   * Whether image `key` shares its epoch with another image without a stop witness or with a
   * reserved thread. Private continuation and Phase 1 fork exclude both.
   */
  hasSiblings(key: number): boolean {
    const set = this.#byKey.get(key)
    const image = set?.images.get(key)
    if (!set || !image) return false
    if (set.reserved.size) return true
    for (const other of set.images.values())
      if (other.key !== key && other.epoch === image.epoch) return true
    return false
  }

  /** Whether an image of `(pid, epoch)` is registered and has no stop witness yet. */
  epochLive(pid: number, epoch: number): boolean {
    const set = this.#processes.get(pid)
    if (!set) return false
    for (const image of set.images.values()) if (image.epoch === epoch) return true
    return false
  }

  /** Every image of `(pid, epoch)` stopped or never launched (an unlaunched member's witness). */
  epochStopped(pid: number, epoch: number): void {
    const set = this.#processes.get(pid)
    if (!set) return
    for (const image of Array.from(set.images.values()))
      if (image.epoch === epoch) this.imageStopped(image.key)
  }

  /** The image whose front-end owns the process's signal claims. */
  mainImage(pid: number): ThreadImage | undefined {
    const set = this.#processes.get(pid)
    return set?.mainImage === undefined ? undefined : set.images.get(set.mainImage)
  }

  image(key: number): ThreadImage | undefined {
    return this.#byKey.get(key)?.images.get(key)
  }

  /**
   * Job-stop quorum for member `(pid, generation)`: every image of that epoch with a granted
   * permit and no stop witness has acknowledged `token` in its own word. A retired image's word is
   * no longer mapped, so it is owed until its stop witness. Undefined when no image of the epoch
   * is registered yet, so the row's own acknowledgement decides.
   */
  quorumAcked(pid: number, generation: number, token: number): boolean | undefined {
    const set = this.#processes.get(pid)
    if (!set) return undefined
    let registered = false
    for (const image of set.images.values()) {
      if (image.epoch !== generation) continue
      registered = true
      if (image.phase === ThreadImagePhase.GRANTED && !acked(image.ack, token)) return false
    }
    return registered ? true : undefined
  }

  #unpublish(key: number): void {
    const set = this.#byKey.get(key)
    const image = set?.images.get(key)
    if (!set || !image?.task) return
    const { index, id } = image.task
    image.task = undefined
    try {
      liveRow(set.handle)?.threadIds.compareExchangeCommitted(index, id, NO_THREAD)
    } catch (error) {
      if (!isCollectedProcess(error)) throw error
    }
  }

  /** The current epoch's image with local ID `tid`. An epoch issues each local ID once. */
  #local(set: ProcessThreadSet, tid: number): ThreadImage | undefined {
    for (const image of set.images.values())
      if (image.tid === tid && image.epoch === set.epoch) return image
    return undefined
  }

  /** The public task of a granted, live image of the set's current epoch, if it has one. */
  #boundTask(
    set: ProcessThreadSet,
    image: ThreadImage | undefined,
    row: DirectoryProcess,
  ): number | undefined {
    if (!image || !liveImage(image) || image.epoch !== set.epoch) return undefined
    if (image.phase !== ThreadImagePhase.GRANTED) return undefined
    if (image.tid === MAIN_THREAD_ID)
      return set.mainImage === image.key ? set.handle.pid : undefined
    const task = image.task
    if (!task || row.threadIds.load(task.index) !== task.id) return undefined
    return task.id
  }

  #set(
    handle: DirectoryHandle,
    generation: number,
    row: DirectoryProcess | undefined,
  ): ProcessThreadSet {
    const existing = this.#processes.get(handle.pid)
    if (existing && existing.handle.slot === handle.slot && existing.epoch >= generation) {
      return existing
    }
    // The predecessor can still owe a stop witness when the successor registers.
    if (existing) {
      this.#copies.get(existing)?.cancel()
      for (const key of existing.images.keys()) this.#unpublish(key)
    }
    const set: ProcessThreadSet = {
      handle,
      logicalPid: row?.processIdentity.pid ?? handle.pid,
      epoch: generation,
      nextTid: MAIN_THREAD_ID + 1,
      images: existing?.handle.slot === handle.slot ? existing.images : new Map(),
      reserved: new Set(),
    }
    this.#processes.set(handle.pid, set)
    for (const key of set.images.keys()) this.#byKey.set(key, set)
    return set
  }

  #add(
    set: ProcessThreadSet,
    tid: number,
    epoch: number,
    source: ThreadAdmission,
    signals?: ThreadSignals,
  ): ThreadImage {
    const key = source.key
    if (this.#byKey.has(key)) throw new ProcessError(ProcessErrno.INVAL, "image already joined")
    const permit = laneWord(source.parkLane, ParkLaneWord.PERMIT)
    const park = laneWord(source.parkLane, ParkLaneWord.PARK)
    const ack = laneWord(source.parkLane, ParkLaneWord.STOP_ACK)
    const image: ThreadImage = {
      tid,
      key,
      epoch,
      phase:
        permit && atomicsLoad(permit, 0) === PermitState.REVOKED
          ? ThreadImagePhase.REVOKED
          : ThreadImagePhase.STARTING,
      retired: false,
      exited: false,
      ...(source.copyControl?.byteLength === COPY_CONTROL_BYTES
        ? { copy: new Int32Array(source.copyControl) }
        : {}),
      ...(permit ? { permit } : {}),
      ...(park ? { park } : {}),
      ...(ack ? { ack } : {}),
      ...(signals ? { signals } : {}),
    }
    set.images.set(key, image)
    this.#byKey.set(key, set)
    return image
  }

  #admissible(handle: DirectoryHandle, epoch: number): ProcessThreadSet {
    const set = this.#processes.get(handle.pid)
    if (!set || set.epoch !== epoch || !epochOpen(liveRow(handle), epoch))
      throw new ProcessError(ProcessErrno.AGAIN, "process no longer admits threads")
    const limit = this.gate.threadLimit?.(set.logicalPid) ?? MAX_PROCESS_THREADS
    if (this.#threadCount(set) >= limit || set.nextTid >= THREAD_ID_LIMIT)
      throw new ProcessError(ProcessErrno.AGAIN, "process thread limit reached")
    return set
  }

  /** Decide one `PENDING` permit; true when this granted it. */
  #grantPermit(
    set: ProcessThreadSet,
    image: ThreadImage,
    row: DirectoryProcess | undefined,
  ): boolean {
    if (image.entryPending && epochOpen(row, image.epoch)) this.enter(image)
    if (image.phase !== ThreadImagePhase.STARTING) return false
    if (!epochOpen(row, image.epoch)) {
      writePermit(image, PermitState.REVOKED, ThreadImagePhase.REVOKED)
      return false
    }
    if (this.#copies.has(set) || this.gate.jobStopped(set.logicalPid)) return false
    writePermit(image, PermitState.GRANTED, ThreadImagePhase.GRANTED)
    return true
  }

  /**
   * Secondary threads of the current epoch, reserved or bound, that have neither announced their
   * exit nor retired. Until its stop witness such an image still holds a Worker, which the page's
   * own cap counts, and stays in the stop quorum and fork's sibling check.
   */
  #threadCount(set: ProcessThreadSet): number {
    let count = set.reserved.size
    for (const image of set.images.values()) {
      if (image.epoch !== set.epoch || image.tid === MAIN_THREAD_ID) continue
      if (liveImage(image)) count++
    }
    return count
  }
}
