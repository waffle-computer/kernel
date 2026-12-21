import {
  cryptoRandomUUID,
  isInstance,
  objectFreeze,
  arrayFrom,
  isSharedArrayBuffer,
  Int32ArrayConstructor,
  NumberConstructor,
  numberIsInteger,
  mathAbs,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsExchange,
  atomicsLoad,
  atomicsStore,
  typedArrayBuffer,
  pipePause,
  typedArrayLength,
  rethrowStackExhaustion,
} from "./intrinsics.ts"
import type { HoldWhile, Readiness, Stream } from "../core/descriptors.js"
import type { KernelEndpoint } from "../core/filesystem.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection, SlotKind } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { pipePollState } from "../core/wasi/poll-state.js"
import type { SharedControlAllocator } from "../memory/control.js"
import { ProgramBufferKind } from "../memory/control.js"
import { ProcessError } from "./types.js"
import {
  clearPipeReservation,
  enterPipeReservation,
  pipeReservationOwner,
  requireBootstrapClaim,
} from "../core/control/bootstrap-claim.ts"
import {
  ENDPOINT_CELL_BYTES,
  PIPE_CLOSED_GENERATION,
  PipeControl,
  PipeErrno,
  PipeFlag,
  PipeLifetime,
  type PipeLifetimeState,
  PipeReaders,
  RING_UNOWNED,
  RingRefs,
  defaultPipeWake,
  waitChanged,
  waitChangedMacrotask,
  notify,
  allocatePipeBuffer,
  validLimit,
} from "./pipe/control.js"
import { high, low } from "./pipe/cursor-word.js"
import {
  PipeClosedBit,
  type PipeEpollFifoOptions,
  type PipeEpollReadiness,
  ReadableEdges,
  WritableEdges,
  closedSequence,
} from "./pipe/epoll.js"
import {
  type PipePublicationRegistry,
  attachPipePublicationRegistry,
  localPipeRegistry,
} from "./pipe/registry.js"
import {
  HEADER,
  RING_HEADER,
  PipeSlot,
  EPOCH_NEEDS_SWEEP,
  LAST_INCARNATION,
  RECLAIMING,
  Section,
  incarnationOf,
  activeSections,
  Ring,
  checkPipeLayout,
  length,
  newPipeBuffer,
  WholeWrite,
  pipeSpace,
} from "./pipe/ring.js"
import { PipeSources, SINGLE_WRITER_STOPPED, TAKE_SINGLE_STOPPED_EMPTY } from "./pipe/source.js"
import { blockOnPipe } from "./pipe/blocking.js"
import type {
  PipeEndpointHandle,
  PipeOptions,
  PipeReservation,
  PipeSharedHandle,
} from "./pipe/handles.js"
import {
  FIRST_USE,
  lifetimeOpen,
  lifetimeWord,
  servesUse,
  type PipeCells,
  type PipeEndCells,
  type PipeParts,
} from "./pipe/reuse.js"
import { ringFind, ringForEach, ringReduce, ringSome } from "./pipe/ring-list.js"

export { PipeErrno } from "./pipe/control.js"
export {
  PipePublicationRegistry,
  attachPipePublicationRegistry,
  type PipePublicationRegistryHandle,
} from "./pipe/registry.js"
export {
  pipeLayoutOf,
  pipeReservationBytes,
  pipeRingOffset,
  pipeSharedPagesInUse,
  type PipeLayout,
  type PoolLayout,
} from "./pipe/ring.js"

export type {
  PipeEndpointHandle,
  PipeOptions,
  PipeReservation,
  PipeSharedHandle,
} from "./pipe/handles.js"

/** `PipeState.reserveHolder`: the home slot refuses a reopen for now; wait and try again. */
export const REOPEN_REFUSED: unique symbol = Symbol("reopen refused")

/** What a reader finds in a pipe: its unread bytes, and whether every writer has closed. */
interface PipeContents {
  readonly nbytes: number
  readonly ended: boolean
}
const DISPOSED_CONTENTS: PipeContents = objectFreeze({ nbytes: -1, ended: true })

function openWriter(ring: PipeSlot): boolean {
  const owner = ring.owner
  return owner !== RING_UNOWNED && !ring.closed
}

export class PipeState {
  readonly control: Int32Array
  readonly shortReads: Int32Array
  readonly sources: PipeSources
  readonly writers: Ring[]
  readonly readers: PipeSlot[]
  readonly capacity: number
  readonly maxWriters: number
  readonly maxReaders: number
  readonly buffer: SharedArrayBuffer
  readonly use: number
  readonly id: string
  readonly allocationId: string
  readonly wake: Int32Array
  readonly registry: PipePublicationRegistry
  private readonly bootstrap?: Int32Array
  readonly reservationOwner: number
  private lastReader = 0
  private lastReaderPid = 0
  private lastReaderSlot = -1
  private lastWriter?: PipeSlot
  private lastAlive = 0
  private readonly readableEdges: ReadableEdges
  private readonly writableEdges = new WritableEdges()
  readonly checkActive?: () => void
  readonly interrupted?: () => boolean
  readonly sharedDirectoryWake: boolean
  /** `PipeOptions.realmLocal`. */
  realmLocal = false
  /** The cells the pipe came with, for its first two ends. */
  firstCells: Partial<PipeCells> | undefined
  constructor(
    handle: Pick<
      PipeEndpointHandle,
      | "id"
      | "allocationId"
      | "buffer"
      | "capacity"
      | "maxWriters"
      | "maxReaders"
      | "wake"
      | "registry"
      | "bootstrapClaim"
      | "use"
    >,
    private readonly allocateShared: SharedControlAllocator = (length) =>
      allocatePipeBuffer(length),
    checkActive?: () => void,
    sharedDirectoryWake = false,
    interrupted?: () => boolean,
  ) {
    this.checkActive = checkActive
    this.interrupted = interrupted
    this.sharedDirectoryWake = sharedDirectoryWake
    // A handle a bootstrap carried enters no pipe section once the broker retired its image.
    requireBootstrapClaim(handle)
    if (handle.bootstrapClaim) this.bootstrap = new Int32ArrayConstructor(handle.bootstrapClaim)
    this.reservationOwner = pipeReservationOwner(this.bootstrap)
    checkPipeLayout(handle.buffer, handle.capacity, handle.maxWriters, handle.maxReaders)
    this.buffer = handle.buffer
    this.use = handle.use
    this.id = handle.id
    this.allocationId = handle.allocationId ?? handle.id
    this.registry = attachPipePublicationRegistry(handle.registry)
    this.capacity = handle.capacity
    this.readableEdges = new ReadableEdges(handle.capacity)
    this.maxWriters = handle.maxWriters
    this.maxReaders = handle.maxReaders
    this.wake = handle.wake
    this.control = new Int32ArrayConstructor(this.buffer, 0, 6)
    this.shortReads = new Int32ArrayConstructor(this.buffer, 40, 1)
    const space = pipeSpace(this.buffer, this.capacity, this.maxWriters, this.maxReaders, () =>
      this.scavenge(),
    )
    const ringBytes = space.layout.ringBytes
    const writerSlots = { __proto__: null, length: this.maxWriters }
    const readerSlots = { __proto__: null, length: this.maxReaders }
    const wake = () => this.signal()
    this.writers = arrayFrom(
      writerSlots,
      (_, slot) => new Ring(space, HEADER + slot * ringBytes, slot, wake, this.registry),
    )
    this.sources = new PipeSources(this.buffer, this.writers, this.control)
    this.readers = arrayFrom(
      readerSlots,
      (_, slot) =>
        new PipeSlot(
          this.buffer,
          HEADER + this.maxWriters * ringBytes + slot * RING_HEADER,
          wake,
          this.registry,
        ),
    )
  }
  /** An exhausted pool takes back pages earlier laps left behind, for example by a reader
   * stopped between its consuming CAS and its release, and wakes anyone waiting for one. */
  private scavenge(): boolean {
    let freed = false
    for (let index = 0; index < this.writers.length; index++) {
      const ring = this.writers[index]!
      pipePause("scavenge.ring")
      if (ring.sweep(false)) freed = true
    }
    if (freed) this.signal()
    return freed
  }
  private get watched(): boolean {
    return atomicsLoad(this.control, PipeControl.WATCHED) !== PipeFlag.CLEAR
  }
  get disposed(): boolean {
    return atomicsLoad(this.control, PipeControl.DISPOSED) !== PipeFlag.CLEAR
  }
  get closed(): boolean {
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      if (generation === PIPE_CLOSED_GENERATION) {
        // The retiring realm may have stopped before releasing every cell: finish for it.
        if (!this.readers[this.readers.length - 1]!.retired) this.retireCells()
        return true
      }
      if (!this.disposed) return this.retireIdle(generation)
      // A disposed pipe admits nobody; retire it once, so its registry cells return.
      if (
        atomicsCompareExchange(
          this.control,
          PipeControl.GENERATION,
          generation,
          PIPE_CLOSED_GENERATION,
        ) !== generation
      )
        continue
      this.retireCells()
      return true
    }
  }
  private slotAlive(index: number): boolean {
    const reader = index >= this.writers.length
    const ring = reader ? this.readers[index - this.writers.length]! : this.writers[index]!
    if (reader) return this.readerPending(ring)
    const pid = ring.owner
    if (!pid) return false
    if (pid !== RECLAIMING && this.registry.isRevoked(mathAbs(pid))) return false
    return pid < 0 ? !ring.closed : ring.references > 0
  }
  /** Retire the pipe if no slot is alive. The one winning CAS releases its registry cells:
   * every endpoint is then dead, and an operation still running holds the cells it uses. */
  private retireIdle(generation: number): boolean {
    if (generation === 0) return false
    if (this.slotAlive(this.lastAlive)) return false
    const total = this.writers.length + this.readers.length
    for (let index = 0; index < total; index++) {
      if (!this.slotAlive(index)) continue
      this.lastAlive = index
      return false
    }
    // A new reservation changes the generation AFTER publishing its negative owner but
    // BEFORE publishing references. A scan that passed that slot cannot retire the pipe.
    if (
      atomicsCompareExchange(
        this.control,
        PipeControl.GENERATION,
        generation,
        PIPE_CLOSED_GENERATION,
      ) !== generation
    )
      return false
    this.retireCells()
    return true
  }
  /** Idempotent, so any realm may finish a retirement another realm began. It goes in ring
   * order, and the last reader's marker is the last one it retires. */
  private retireCells(): void {
    ringForEach(this.writers, (ring) => ring.retire())
    ringForEach(this.readers, (ring) => ring.retire())
  }
  private admit(): void {
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      if (generation === PIPE_CLOSED_GENERATION || this.disposed)
        throw new Error("pipe endpoint is closed")
      const next = generation === -2 ? 1 : (generation + 1) | 0
      if (
        atomicsCompareExchange(this.control, PipeControl.GENERATION, generation, next) ===
        generation
      )
        return
    }
  }
  signal(): void {
    notify(this.wake)
  }
  private signalLifecycle(): void {
    atomicsAdd(this.control, PipeControl.READER_EPOCH, 1)
    this.signal()
  }
  private readerAlive(ring: PipeSlot): boolean {
    const pid = ring.owner
    if (pid <= 0 || ring.references <= 0) return false
    if (this.registry.local) return true
    if (pid !== this.lastReaderPid) {
      this.lastReaderPid = pid
      this.lastReaderSlot = this.registry.ownerSlot(pid)
    }
    return !this.registry.isRevokedAt(pid, this.lastReaderSlot)
  }
  /**
   * Who can still read this pipe, as one observation. A slot scanned empty can take a reader
   * before a later slot's closes, so a scan that finds no live reader counts only if no end
   * opened or closed during it. GENERATION moves before a new reader is live, so it alone keeps
   * the scan from reporting a pipe gone while one is. READER_EPOCH moves once a reader is live or
   * gone: without it a scan that saw the new reader still opening and the old one closed would
   * answer PENDING, though a reader was there all along. Each repeat needs another such change,
   * so the scan ends.
   */
  readerPresence(): PipeReaders {
    // Check the reader found alive last time before scanning every slot.
    if (this.readerAlive(this.readers[this.lastReader]!)) return PipeReaders.LIVE
    for (;;) {
      const epoch = atomicsLoad(this.control, PipeControl.READER_EPOCH)
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      const presence = this.scanReaders()
      if (presence === PipeReaders.LIVE) return presence
      if (
        atomicsLoad(this.control, PipeControl.GENERATION) === generation &&
        atomicsLoad(this.control, PipeControl.READER_EPOCH) === epoch
      )
        return presence
    }
  }
  private scanReaders(): PipeReaders {
    let presence: PipeReaders = PipeReaders.GONE
    for (let index = 0; index < this.readers.length; index++) {
      const ring = this.readers[index]!
      if (this.readerAlive(ring)) {
        this.lastReader = index
        return PipeReaders.LIVE
      }
      if (this.readerPending(ring)) presence = PipeReaders.PENDING
    }
    return presence
  }
  epollState(rights: bigint, fifo?: PipeEpollFifoOptions): PipeEpollReadiness {
    const hideHangup = fifo?.hideHangup === true
    const canRead = (rights & RIGHT_FD_READ) !== 0n
    const canWrite = (rights & RIGHT_FD_WRITE) !== 0n
    let mask = 0
    let inSeq = 0
    let outSeq = 0
    const disposed = this.disposed
    const tickets = atomicsLoad(this.sources.sequence, 0)
    const gen = atomicsLoad(this.control, PipeControl.GENERATION)
    let bits = 0
    if (disposed) bits |= PipeClosedBit.DISPOSED
    const readers = this.readerPresence()
    if (readers === PipeReaders.GONE) bits |= PipeClosedBit.READER_HANGUP
    if (readers === PipeReaders.LIVE) bits |= PipeClosedBit.HAS_READERS

    if (!canRead && this.eof()) bits |= PipeClosedBit.EOF
    if (canRead) {
      // Before the count: a read that does not see the mark yet took its bytes before this scan
      // counts the ones it left.
      if (!this.watched) atomicsStore(this.control, PipeControl.WATCHED, PipeFlag.SET)
      const { nbytes, ended } = disposed ? DISPOSED_CONTENTS : this.contents()
      if (ended) bits |= PipeClosedBit.EOF
      const hangup = !hideHangup && (ended || nbytes < 0)
      const readable = nbytes > 0 || hangup
      mask |= pipePollState(rights & RIGHT_FD_READ, {
        readable,
        writable: false,
        hangup,
        nbytes: nbytes > 0 ? nbytes : 0,
      })
      inSeq = this.readableEdges.scan(
        this.sources.published,
        atomicsLoad(this.shortReads, 0),
        tickets,
      )
    }

    if (canWrite) {
      const { anyFull, consumed } = this.writerEpollStats()
      const rawHangup = disposed || readers === PipeReaders.GONE
      const hangup = !hideHangup && rawHangup
      const writeMask = pipePollState(rights & RIGHT_FD_WRITE, {
        readable: false,
        writable: (readers === PipeReaders.LIVE || hangup) && !disposed && !anyFull,
        hangup,
        nbytes: 0,
      })
      mask |= canRead ? writeMask & PollEvent.POLLOUT : writeMask
      // Not `hangup`: whether a watch hides it must not look like a change of the pipe.
      outSeq = this.writableEdges.scan(
        (readers === PipeReaders.LIVE || rawHangup) && !anyFull,
        low(tickets),
        consumed,
      )
    }

    return { mask, inSeq, outSeq, errHupSeq: closedSequence(gen, bits, hideHangup) }
  }

  /** Whether a live writer's ring is full, and the sum of every ring's consumed cursor. A slot that
   * was ever owned keeps an owner, so one without has no bytes to count. */
  private writerEpollStats(): { readonly anyFull: boolean; readonly consumed: number } {
    let anyFull = false
    let consumed = 0
    this.sources.forEachAdmittedWriter((ring) => {
      const pid = ring.owner
      if (pid === RING_UNOWNED) return
      consumed = (consumed + low(ring.load(1))) | 0
      const liveWriter =
        pid > 0 && ring.references > 0 && !ring.closed && !this.registry.isRevoked(pid)
      if (liveWriter && !ring.writable) anyFull = true
    })
    return { anyFull, consumed }
  }

  private readerPending(ring: PipeSlot): boolean {
    const pid = ring.owner
    if (pid === RECLAIMING) return !ring.abandoned
    if (pid === 0 || this.registry.isRevoked(mathAbs(pid))) return false
    return pid < 0 || ring.references > 0
  }
  /** Whether every writer has closed, as one observation. */
  eof(): boolean {
    // Remember only where to look. A slot may close or change hands between a read and a poll.
    if (this.lastWriter && openWriter(this.lastWriter)) return false
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      const writer = ringFind(this.writers, openWriter)
      if (writer) {
        this.lastWriter = writer
        return false
      }
      // A child can reserve or reopen an earlier, already-scanned slot before its parent closes a
      // later slot. Validate the admission epoch so those two observations cannot manufacture EOF
      // while a reserved writer is still alive. A repeat needs another admission, so this ends.
      if (atomicsLoad(this.control, PipeControl.GENERATION) === generation) return true
    }
  }
  /** Sample writers before bytes so a final write cannot follow the count.
   * A new admission invalidates the snapshot, including a FIFO reopening. */
  contents(): PipeContents {
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      const open = this.sources.openBytes()
      const singleOpen = open !== undefined && open >= 0
      const ended = singleOpen ? false : this.eof()
      let nbytes: number
      if (singleOpen) nbytes = open
      else
        nbytes =
          open === SINGLE_WRITER_STOPPED && ended
            ? this.sources.stoppedBytes
            : this.sources.queued()
      if (atomicsLoad(this.control, PipeControl.GENERATION) === generation) return { nbytes, ended }
    }
  }
  /** After a positive short read an edge-triggered caller may sleep. Count
   * the suffix as new before waking it, independently of the published count. */
  fellShort(): void {
    if (this.watched && !this.sources.drained && this.sources.queued() > 0)
      atomicsAdd(this.shortReads, 0, 1)
  }
  /** A reference for `pid`'s end with its lifetime cell: a reservation bound at once. */
  retain(
    pid: number,
    mode: PipeDirection,
    fdflags?: SharedArrayBuffer,
    descriptionId?: string,
  ): PipeEndpoint {
    this.checkProcess(pid)
    const cells = fdflags === undefined ? this.takeFirstCells(mode) : undefined
    // Allocate before acquiring a ring reference, so failed allocation owns no endpoint.
    const flags = fdflags ?? cells?.fdflags ?? this.allocateShared(ENDPOINT_CELL_BYTES)
    const descId = fdflags === undefined ? cryptoRandomUUID() : descriptionId
    const lifetime = cells?.lifetime ?? this.allocateShared(ENDPOINT_CELL_BYTES)
    return this.bind(this.reserve(pid, mode), lifetime, flags, descId)
  }
  /** The cells the pipe came with for its first end of `mode`, once. */
  private takeFirstCells(mode: PipeDirection): PipeEndCells | undefined {
    const cells = this.firstCells
    if (!cells) return undefined
    if (mode === PipeDirection.WRITE) {
      this.firstCells = { read: cells.read }
      return cells.write
    }
    this.firstCells = { write: cells.write }
    return cells.read
  }
  private checkProcess(pid: number): void {
    if (!numberIsInteger(pid) || pid <= 0 || pid > 0x7fffffff || this.closed)
      throw new Error("invalid pipe process")
    if (
      this.registry.isRevoked(pid) ||
      ringSome(this.writers, (ring) => ring.owner === pid && ring.references < 0) ||
      ringSome(this.readers, (ring) => ring.owner === pid && ring.references < 0)
    )
      throw new Error("pipe process is revoked")
  }
  /**
   * One more reference on `pid`'s ring for `mode`, with no lifetime cell yet. The token is
   * consumed exactly once, by `bind` or by `release`.
   */
  reserve(pid: number, mode: PipeDirection): PipeReservation {
    this.checkProcess(pid)
    enterPipeReservation(this.bootstrap)
    try {
      return this.reserveSlot(pid, mode)
    } finally {
      clearPipeReservation(this.bootstrap)
    }
  }
  /**
   * The endpoint that owns `reservation`'s reference; its close releases the reference. `lifetime`
   * is a cell no other end uses.
   */
  bind(
    reservation: PipeReservation,
    lifetime: SharedArrayBuffer | ArrayBuffer,
    fdflags: SharedArrayBuffer | ArrayBuffer,
    descriptionId?: string,
  ): PipeEndpoint {
    const { pid, mode, slot, incarnation } = this.checkedReservation(reservation)
    atomicsStore(new Int32ArrayConstructor(lifetime), 0, lifetimeWord(this.use, PipeLifetime.OPEN))
    return new PipeEndpoint(this, pid, mode, slot, incarnation, lifetime, fdflags, descriptionId)
  }
  /** Drop an unbound reservation's reference. */
  release(reservation: PipeReservation): void {
    const { mode, slot, incarnation } = this.checkedReservation(reservation)
    this.releaseSlot(mode, slot, incarnation)
  }
  /**
   * Whether `pid` holds ring `slot` of `mode` at `incarnation`: a process-level hold of that
   * end, not any one open description of it.
   */
  holds(pid: number, mode: PipeDirection, slot: number, incarnation: number): boolean {
    const ring = (mode === PipeDirection.WRITE ? this.writers : this.readers)[slot]
    return (
      ring !== undefined &&
      !this.disposed &&
      ring.owner === pid &&
      ring.incarnation === incarnation &&
      ring.references > 0 &&
      !this.registry.isRevoked(pid)
    )
  }
  private checkedReservation(reservation: PipeReservation): PipeReservation {
    const rings = reservation.mode === PipeDirection.WRITE ? this.writers : this.readers
    if (
      reservation.pipeId !== this.id ||
      (reservation.mode !== PipeDirection.READ && reservation.mode !== PipeDirection.WRITE) ||
      !numberIsInteger(reservation.slot) ||
      reservation.slot < 0 ||
      reservation.slot >= rings.length
    )
      throw new RangeError("invalid pipe reservation")
    return reservation
  }
  /** Release one reference on a ring, freezing the ring when it was the last. */
  releaseSlot(mode: PipeDirection, slot: number, incarnation: number): void {
    // The page closes a dead process's ends late: by then the buffer may serve another pipe.
    if (!servesUse(this)) return
    const ring = (mode === PipeDirection.WRITE ? this.writers : this.readers)[slot]!
    const section = ring.enter(incarnation, this.reservationOwner)
    if (section !== Section.NONE) {
      try {
        this.dropReference(ring, mode)
      } finally {
        ring.leave(section)
      }
    }
    void this.closed
    this.signalLifecycle()
  }
  private dropReference(ring: PipeSlot, mode: PipeDirection): void {
    for (;;) {
      const refs = ring.references
      if (refs <= 0) {
        if (!ring.closed) this.freezeRing(ring, mode)
        return
      }
      if (atomicsCompareExchange(ring.refs, 0, refs, refs - 1) !== refs) continue
      if (refs === 1) this.freezeRing(ring, mode)
      return
    }
  }
  private freezeRing(ring: PipeSlot, mode: PipeDirection): void {
    // Closing the marker last lets a later close finish an interrupted freeze.
    if (mode === PipeDirection.READ) this.freezeConsumption()
    ring.freezeOwner()
  }
  private freezeConsumption(): void {
    this.sources.forEachAdmittedWriter((ring) => ring.freezeConsumption())
  }
  private reserveSlot(pid: number, mode: PipeDirection): PipeReservation {
    const rings = mode === PipeDirection.WRITE ? this.writers : this.readers
    // Deterministic probing makes simultaneous reservation of the SAME pid contend on the
    // same slot. Negative owner is an unpublished reservation, never a live writer/reader.
    let selected = -1
    let incarnation = 0
    for (let probe = 0; probe < rings.length; probe++) {
      const slot = (pid + probe) % rings.length
      const ring = rings[slot]!
      const owner = ring.owner
      if (owner === -pid) throw new Error("pipe process reservation is in progress")
      const own = owner === pid ? this.claimOwn(ring, pid, mode) : undefined
      if (own !== undefined) {
        selected = slot
        incarnation = own
        break
      }
      if (owner !== 0 || !this.claimFresh(ring, pid, mode, slot)) continue
      selected = slot
      incarnation = ring.incarnation
      break
    }
    if (selected < 0) {
      for (let probe = 0; probe < rings.length; probe++) {
        const slot = (pid + probe) % rings.length
        const reclaimed = this.reclaim(rings[slot]!, pid, mode)
        if (reclaimed === undefined) continue
        selected = slot
        incarnation = reclaimed
        break
      }
    }
    if (selected < 0)
      throw new ProcessError(
        PipeErrno.NFILE,
        `pipe ${mode} process limit reached: ${rings.length} slots are live, busy or incarnation-exhausted`,
      )
    return this.reserved(pid, mode, selected, incarnation)
  }
  /** The reservation for a slot `pid` now holds one more reference on. */
  private reserved(
    pid: number,
    mode: PipeDirection,
    slot: number,
    incarnation: number,
  ): PipeReservation {
    try {
      if (this.registry.isRevoked(pid)) throw new Error("pipe process is revoked")
      this.signalLifecycle()
      return { pipeId: this.id, pid, mode, slot, incarnation }
    } catch (error) {
      this.releaseSlot(mode, slot, incarnation)
      throw error
    }
  }
  /**
   * One more reference on `holder`'s home slot for `mode`: a fresh claim, one more on a live
   * slot, or a reopen in place of a slot its last release froze. `undefined` once the pipe has
   * closed; `REOPEN_REFUSED` while a section holds the
   * slot. Only the holder reserves on its pipe, so its home slot is the only one it uses.
   */
  reserveHolder(
    holder: number,
    mode: PipeDirection,
  ): PipeReservation | typeof REOPEN_REFUSED | undefined {
    if (this.closed) return undefined
    this.checkProcess(holder)
    enterPipeReservation(this.bootstrap)
    try {
      return this.reserveHome(holder, mode)
    } finally {
      clearPipeReservation(this.bootstrap)
    }
  }
  private reserveHome(
    holder: number,
    mode: PipeDirection,
  ): PipeReservation | typeof REOPEN_REFUSED | undefined {
    const rings = mode === PipeDirection.WRITE ? this.writers : this.readers
    const slot = holder % rings.length
    const ring = rings[slot]!
    const owner = ring.owner
    if (owner === RING_UNOWNED || (owner === holder && ring.references > 0))
      return this.reserveSlot(holder, mode)
    // Only the holder reserves on a FIFO's pipe, so another owner here is a kernel bug.
    if (owner !== holder)
      throw new ProcessError(PipeErrno.INVAL, "pipe holder slot belongs to another process")
    const incarnation = this.reopenFrozen(ring, holder, mode)
    if (typeof incarnation !== "number") return incarnation
    return this.reserved(holder, mode, slot, incarnation)
  }
  /** `reclaim` for the holder's own frozen slot: the same fencing, but a failure on a live pipe
   * leaves the slot frozen for the next open instead of revoking the holder. */
  private reopenFrozen(
    ring: PipeSlot,
    holder: number,
    mode: PipeDirection,
  ): number | typeof REOPEN_REFUSED | undefined {
    const epoch = atomicsLoad(ring.epoch, 0)
    const incarnation = incarnationOf(low(epoch))
    if (incarnation === LAST_INCARNATION)
      throw new ProcessError(
        PipeErrno.NFILE,
        `pipe ${mode} holder slot reopened ${LAST_INCARNATION} times`,
      )
    if (activeSections(low(epoch), high(epoch)) || !ring.closed) return REOPEN_REFUSED
    const reservation = ring.beginReservation(this.reservationOwner, holder)
    if (reservation === undefined) return REOPEN_REFUSED
    try {
      return (
        this.reclaimReserved(ring, holder, incarnation, holder, mode, this.refreezeHolder) ??
        REOPEN_REFUSED
      )
    } catch (error) {
      rethrowStackExhaustion(error)
      // Retirement won: admission or the cursor's RETIRED check refused the reopen.
      if (this.closed) return undefined
      throw error
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  /** Whether `holder`'s home ring for `mode` has references: a reserved or live end. */
  holderPresent(holder: number, mode: PipeDirection): boolean {
    const rings = mode === PipeDirection.WRITE ? this.writers : this.readers
    const ring = rings[holder % rings.length]!
    return ring.owner === holder && ring.references > 0 && !this.registry.isRevoked(holder)
  }
  /** Back to the state the holder's last release left: owner set, cursors stopped, and the
   * reference word untouched, so a revocation that raced the reopen stands. */
  private readonly refreezeHolder = (ring: PipeSlot, holder: number, mode: PipeDirection): void => {
    this.freezeRing(ring, mode)
    atomicsStore(ring.pid, 0, holder)
    this.signalLifecycle()
  }
  private claimOwn(ring: PipeSlot, pid: number, mode: PipeDirection): number | undefined {
    const { incarnation, mode: section } = ring.enterCurrent(this.reservationOwner)
    try {
      if (ring.owner !== pid) return undefined
      if (this.addReference(ring)) return incarnation
    } finally {
      ring.leave(section)
    }
    return this.reclaim(ring, pid, mode, this.refreezeHolder)
  }
  /** One more reference on a live ring; `false` when its last one was released. */
  private addReference(ring: PipeSlot): boolean {
    for (;;) {
      const refs = ring.references
      if (refs < 0) throw new Error("pipe process is revoked")
      if (refs === 0) return false
      if (atomicsCompareExchange(ring.refs, 0, refs, refs + 1) === refs) return true
    }
  }
  private claimFresh(ring: PipeSlot, pid: number, mode: PipeDirection, slot: number): boolean {
    const reservation = ring.beginReservation(this.reservationOwner, pid)
    if (reservation === undefined) return false
    try {
      if (atomicsCompareExchange(ring.pid, 0, RING_UNOWNED, -pid) !== RING_UNOWNED) return false
      // Never clear a bit. A closed or reclaimed writer may still have committed records.
      if (mode === PipeDirection.WRITE) this.sources.admitWriter(slot)
      this.occupy(ring, pid, false)
      return true
    } catch (error) {
      this.abandon(ring, pid, mode)
      throw error
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  private reclaim(
    ring: PipeSlot,
    pid: number,
    mode: PipeDirection,
    failed = this.abandon,
  ): number | undefined {
    const owner = ring.owner
    const epoch = atomicsLoad(ring.epoch, 0)
    const incarnation = incarnationOf(low(epoch))
    if (owner <= 0 || activeSections(low(epoch), high(epoch)) || incarnation === LAST_INCARNATION)
      return undefined
    if (!ring.closed || (ring.references > 0 && !this.registry.isRevoked(owner))) return undefined
    // Writers append after old committed records. The consumer keeps its cursor and pin;
    // counted sections exclude old producers even when committed bytes remain.
    const reservation = ring.beginReservation(this.reservationOwner, pid)
    if (reservation === undefined) return undefined
    try {
      return this.reclaimReserved(ring, owner, incarnation, pid, mode, failed)
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  /** Under the caller's reservation, which every change of a slot's incarnation takes first. */
  private advanceReserved(ring: PipeSlot, owner: number, incarnation: number): boolean {
    // The owner may have reopened this slot since the caller inspected it.
    if (ring.incarnation !== incarnation) return false
    if (atomicsCompareExchange(ring.pid, 0, owner, RECLAIMING) !== owner) return false
    if (!ring.advance(incarnation)) {
      atomicsStore(ring.pid, 0, owner)
      this.signalLifecycle()
      return false
    }
    return true
  }
  private reclaimReserved(
    ring: PipeSlot,
    owner: number,
    incarnation: number,
    pid: number,
    mode: PipeDirection,
    failed: (ring: PipeSlot, pid: number, mode: PipeDirection) => void,
  ): number | undefined {
    if (!this.advanceReserved(ring, owner, incarnation)) return undefined
    try {
      pipePause("reclaim.advanced")
      // The advanced incarnation fences every earlier producer and the new one is not
      // admitted yet, so pages a stopped writer or reader left behind can all go now.
      if (isInstance(ring, Ring)) ring.sweep(true)
      atomicsStore(ring.refs, 0, RingRefs.NONE)
      this.occupy(ring, pid, true)
      return incarnation + 1
    } catch (error) {
      failed(ring, pid, mode)
      throw error
    }
  }
  private occupy(ring: PipeSlot, pid: number, reclaiming: boolean): void {
    ring.bind(pid)
    if (reclaiming) {
      pipePause("reclaim.bound")
      atomicsStore(ring.pid, 0, -pid)
    }
    this.admit()
    if (this.registry.isRevoked(pid)) throw new Error("pipe process is revoked")
    if (atomicsCompareExchange(ring.refs, 0, RingRefs.NONE, RingRefs.FIRST) !== RingRefs.NONE)
      throw new Error("pipe process is revoked")
    atomicsStore(ring.pid, 0, pid)
  }
  private readonly abandon = (ring: PipeSlot, pid: number, mode: PipeDirection): void => {
    atomicsStore(ring.refs, 0, RingRefs.FROZEN)
    this.freezeRing(ring, mode)
    atomicsStore(ring.pid, 0, pid)
    this.signalLifecycle()
  }
  private revokeRing(ring: PipeSlot, pid: number, readers: boolean): void {
    const { mode: section } = ring.enterCurrent(this.reservationOwner)
    try {
      if (mathAbs(ring.owner) !== pid) return
      atomicsExchange(ring.refs, 0, RingRefs.FROZEN)
      this.freezeRing(ring, readers ? PipeDirection.READ : PipeDirection.WRITE)
    } finally {
      ring.leave(section)
    }
  }
  revoke(pid: number, mode?: PipeDirection): void {
    const revokeRings = (rings: readonly PipeSlot[], readers: boolean): void => {
      ringForEach(rings, (ring) => this.revokeRing(ring, pid, readers))
    }
    if (mode === PipeDirection.READ) revokeRings(this.readers, true)
    else if (mode === PipeDirection.WRITE) revokeRings(this.writers, false)
    else {
      revokeRings(this.writers, false)
      revokeRings(this.readers, true)
    }
    this.signalLifecycle()
  }
  /** Physical exit can precede or follow PID revocation. A live sibling may still write. */
  acknowledgeWorkerStopped(deadImageId: number): boolean {
    if (!deadImageId) return false
    let cleared = false
    for (let index = 0; index < this.readers.length; index++) {
      const ring = this.readers[index]!
      if (!ring.clearStoppedOwner(deadImageId, false)) continue
      cleared = true
      this.finishAbandonedRelease(ring, PipeDirection.READ, ring.incarnation)
    }
    for (let index = 0; index < this.writers.length; index++) {
      const ring = this.writers[index]!
      if (!ring.clearStoppedOwner(deadImageId, true)) continue
      cleared = true
      this.sweepPendingWriter(ring)
    }
    if (cleared) this.signal()
    return cleared
  }
  sweepPendingWriters(): void {
    this.sources.forEachAdmittedWriter((ring) => this.sweepPendingWriter(ring))
  }
  finishAbandonedRelease(ring: PipeSlot, mode: PipeDirection, incarnation: number): void {
    if (!servesUse(this)) return
    const owner = ring.owner
    if (owner <= 0 || ring.references > RingRefs.NONE || ring.closed) return
    const section = ring.enter(incarnation, this.reservationOwner)
    if (section === Section.NONE) return
    try {
      if (ring.owner !== owner || ring.references > RingRefs.NONE || ring.closed) return
      this.freezeRing(ring, mode)
      this.signalLifecycle()
    } finally {
      ring.leave(section)
    }
  }
  private sweepPendingWriter(ring: Ring): void {
    const epoch = atomicsLoad(ring.epoch, 0)
    const lo = low(epoch)
    if (!(lo & EPOCH_NEEDS_SWEEP)) return
    const owner = ring.owner
    if (owner <= 0) return
    const incarnation = incarnationOf(lo)
    // Finish a last release even when another section still prevents the fenced sweep.
    this.finishAbandonedRelease(ring, PipeDirection.WRITE, incarnation)
    if (activeSections(lo, high(epoch)) || incarnation === LAST_INCARNATION) return
    if (!ring.closed || (ring.references > 0 && !this.registry.isRevoked(owner))) return
    this.sweepAbandonedWriter(ring, owner, incarnation)
  }
  private sweepAbandonedWriter(ring: Ring, owner: number, incarnation: number): void {
    const reservation = ring.beginReservation(this.reservationOwner, owner, true)
    if (reservation === undefined) return
    let advanced = false
    try {
      // A reclaim may have won before the reservation. Never advance its replacement.
      const lo = low(atomicsLoad(ring.epoch, 0))
      if (!(lo & EPOCH_NEEDS_SWEEP) || ring.owner !== owner || incarnationOf(lo) !== incarnation)
        return
      if (!this.advanceReserved(ring, owner, incarnation)) return
      advanced = true
      try {
        ring.sweep(true)
      } finally {
        atomicsStore(ring.pid, 0, owner)
      }
    } finally {
      ring.releaseReservation(reservation)
      if (advanced) this.signal()
    }
  }
  recoverReservations(owner: number): void {
    const writers = ringReduce(
      this.writers,
      0,
      (count, ring) => count + NumberConstructor(ring.recoverReservation(owner)),
    )
    const readers = ringReduce(
      this.readers,
      0,
      (count, ring) => count + NumberConstructor(ring.recoverReservation(owner)),
    )
    if (readers) this.freezeConsumption()
    if (writers || readers) this.signalLifecycle()
  }
}

/** A reference to one reading/writing process's endpoint, usable directly or after cloning its
 * handle into a worker. Duplicated descriptors should share one OpenDescription as usual.
 */
export class PipeEndpoint implements Stream {
  readonly kind = "pipe" as const
  readonly endsWithSlot = true
  readonly notification: Int32Array
  /** The kernel allocates a pipe end's endpoint id when it installs the slot. */
  readonly kernelEndpoint: KernelEndpoint
  private readonly lifetime: Int32Array
  private readonly flags: Int32Array
  private readonly slotRing: PipeSlot
  private readonly writerRing: Ring | undefined
  private readonly localRegistry: boolean
  private readonly ownerSlot: number
  constructor(
    private readonly state: PipeState,
    readonly pid: number,
    readonly mode: PipeDirection,
    readonly slot: number,
    readonly incarnation: number,
    lifetime: SharedArrayBuffer | ArrayBuffer,
    fdflags: SharedArrayBuffer | ArrayBuffer,
    readonly descriptionId?: string,
  ) {
    this.notification = state.wake
    this.writerRing = mode === PipeDirection.WRITE ? state.writers[slot] : undefined
    this.slotRing = this.writerRing ?? state.readers[slot]!
    this.localRegistry = state.registry.local
    this.ownerSlot = this.localRegistry ? -1 : state.registry.ownerSlot(pid)
    const endpoint = {
      slotKind: SlotKind.PIPE,
      endpointId: 0,
      secondary: mode === PipeDirection.WRITE,
    }
    this.kernelEndpoint = state.realmLocal
      ? endpoint
      : {
          ...endpoint,
          ring: {
            pipeId: state.id,
            pid,
            slot,
            incarnation,
            directoryWake: state.sharedDirectoryWake,
            ...(descriptionId !== undefined ? { descriptionId } : {}),
          },
          pipeFlags: {
            buffer: fdflags as SharedArrayBuffer,
            allocationId: state.allocationId,
            posted: undefined,
            kernelWrites: false,
          },
          hold: () => this.holdRing(),
        }
    this.lifetime = new Int32ArrayConstructor(lifetime)
    this.flags = new Int32ArrayConstructor(fdflags, 0, 1)
  }
  get live(): boolean {
    const ring = this.slotRing
    return (
      !this.state.disposed &&
      lifetimeOpen(atomicsLoad(this.lifetime, 0), this.state.use) &&
      ring.owner === this.pid &&
      ring.references > 0 &&
      ring.incarnation === this.incarnation &&
      (this.localRegistry || !this.state.registry.isRevokedAt(this.pid, this.ownerSlot))
    )
  }
  get fdflags(): number {
    return atomicsLoad(this.flags, 0)
  }
  set fdflags(value: number) {
    atomicsStore(this.flags, 0, value)
  }
  handle(): PipeEndpointHandle {
    return {
      id: this.state.id,
      allocationId: this.state.allocationId,
      buffer: this.state.buffer,
      capacity: this.state.capacity,
      maxWriters: this.state.maxWriters,
      maxReaders: this.state.maxReaders,
      wake: this.notification,
      pid: this.pid,
      mode: this.mode,
      slot: this.slot,
      incarnation: this.incarnation,
      lifetime: typedArrayBuffer(this.lifetime) as SharedArrayBuffer,
      fdflags: typedArrayBuffer(this.flags) as SharedArrayBuffer,
      ...(this.descriptionId !== undefined ? { descriptionId: this.descriptionId } : {}),
      registry: this.state.registry.handle(),
      use: this.state.use,
    }
  }
  forProcess(pid: number): PipeEndpoint {
    if (!this.live) throw closedEnd()
    return pid === this.pid
      ? this
      : this.state.retain(
          pid,
          this.mode,
          typedArrayBuffer(this.flags) as SharedArrayBuffer,
          this.descriptionId,
        )
  }
  /** Throws `EBADF` once the end is closed, which another thread may do meanwhile. */
  retainSuccessor(): PipeEndpoint {
    if (!this.live) throw closedEnd()
    try {
      return this.state.retain(
        this.pid,
        this.mode,
        typedArrayBuffer(this.flags) as SharedArrayBuffer,
        this.descriptionId,
      )
    } catch (error) {
      rethrowStackExhaustion(error)
      throw this.live ? error : closedEnd()
    }
  }
  inherit(pid: number): PipeEndpoint {
    return this.forProcess(pid)
  }
  revoke(): void {
    this.state.registry.revoke(this.pid)
    this.state.revoke(this.pid, this.mode)
  }
  close(): void {
    this.release(PipeLifetime.OPEN)
  }
  /**
   * The kernel holds this end's ring for the process: the process's last slot of the end decides
   * when the reference goes, so `close` no longer releases it and the returned function does.
   */
  private holdRing(): () => void {
    // The page and Worker imported the same lifetime. Once the kernel owns it,
    // disposing the page proxy must not consume the successor's same-PID reference.
    this.moveLifetime(PipeLifetime.OPEN, PipeLifetime.KERNEL)
    return () => this.release(PipeLifetime.KERNEL)
  }
  private release(owner: Exclude<PipeLifetimeState, typeof PipeLifetime.CLOSED>): void {
    if (this.moveLifetime(owner, PipeLifetime.CLOSED)) {
      this.state.releaseSlot(this.mode, this.slot, this.incarnation)
      return
    }
    if (atomicsLoad(this.lifetime, 0) === lifetimeWord(this.state.use, PipeLifetime.CLOSED))
      this.state.finishAbandonedRelease(this.slotRing, this.mode, this.incarnation)
  }
  /** False when the end was not `from`, or its cell serves an end of a later pipe. */
  private moveLifetime(from: PipeLifetimeState, to: PipeLifetimeState): boolean {
    const word = lifetimeWord(this.state.use, from)
    const next = lifetimeWord(this.state.use, to)
    return atomicsCompareExchange(this.lifetime, 0, word, next) === word
  }
  tryWrite(chunks: readonly Uint8Array[]): number {
    return this.writeNow(chunks, WholeWrite.ATOMIC)
  }
  /** Every byte at once, or `undefined` when the write may go in parts. */
  writeWhole(chunks: readonly Uint8Array[]): number | undefined {
    const result = this.writeNow(chunks, WholeWrite.ALL)
    return result === -PipeErrno.AGAIN && !this.writerRing!.atomic(length(chunks))
      ? undefined
      : result
  }
  private writeNow(chunks: readonly Uint8Array[], wholes: WholeWrite): number {
    if (this.mode !== PipeDirection.WRITE || !this.live) return -PipeErrno.BADF
    if (!length(chunks)) return 0
    const readers = this.state.readerPresence()
    if (readers !== PipeReaders.LIVE)
      return readers === PipeReaders.GONE ? -PipeErrno.PIPE : -PipeErrno.AGAIN
    const result = this.writerRing!.write(
      chunks,
      this,
      this.state.sources.sequence,
      this.incarnation,
      this.state.reservationOwner,
      wholes,
    )
    if (result > 0) this.state.signal()
    return result
  }
  /** `request` is what the program asked for, when `chunks` holds only the part one reply can carry. */
  tryRead(chunks: readonly Uint8Array[], request?: number): number {
    if (this.mode !== PipeDirection.READ) return -PipeErrno.BADF
    const wanted = length(chunks)
    if (!wanted) return this.live ? 0 : -PipeErrno.BADF
    const asked = request ?? wanted
    for (;;) {
      const taken = this.state.sources.take(chunks, wanted, this)
      if (taken === null) return this.live ? -PipeErrno.AGAIN : -PipeErrno.BADF
      if (taken > 0) {
        if (taken < asked) this.state.fellShort()
        this.state.signal()
        return taken
      }
      if (taken === TAKE_SINGLE_STOPPED_EMPTY) {
        const eofResult = this.confirmSingleEof()
        if (eofResult !== undefined) return eofResult
      } else if (taken < 0 && taken !== -PipeErrno.AGAIN) return taken
      const { nbytes, ended } = this.state.contents()
      if (!this.live) return -PipeErrno.BADF
      if (!nbytes) return ended ? 0 : -PipeErrno.AGAIN
    }
  }
  private confirmSingleEof(): number | undefined {
    if (!this.live) return -PipeErrno.BADF
    const unchanged =
      this.state.eof() &&
      atomicsLoad(this.state.control, PipeControl.GENERATION) ===
        this.state.sources.stoppedGeneration
    return unchanged ? 0 : undefined
  }
  read(chunks: readonly Uint8Array[], held?: HoldWhile): number {
    return blockOnPipe(this.notification, this.state, () => this.tryRead(chunks), held)
  }
  write(chunks: readonly Uint8Array[], held?: HoldWhile): number {
    return blockOnPipe(this.notification, this.state, () => this.tryWrite(chunks), held)
  }
  readiness(): Readiness {
    if (!this.live) return this.closedReadiness()
    if (this.mode === PipeDirection.WRITE) {
      const readers = this.state.readerPresence()
      const hangup = readers === PipeReaders.GONE
      const readiness = {
        readable: false,
        writable: readers !== PipeReaders.PENDING && this.writerRing!.writable,
        hangup,
        nbytes: 0,
      }
      if (!hangup) return readiness
      // Guest-only stdio grants both directions. Preserve Preview 1's hangup while
      // reporting the lost reader as POLLERR on this write end, even when full.
      const poll = readiness.writable ? PollEvent.POLLOUT | PollEvent.POLLERR : PollEvent.POLLERR
      return { ...readiness, poll }
    }
    const { nbytes, ended } = this.state.contents()
    return { readable: nbytes > 0 || ended, writable: false, hangup: ended, nbytes }
  }
  unreadBytes(): number {
    if (!this.live) return -PipeErrno.BADF
    const { nbytes } = this.state.contents()
    return nbytes
  }
  private closedReadiness(): Readiness {
    return { readable: this.mode === PipeDirection.READ, writable: false, hangup: true, nbytes: 0 }
  }
  async waitReaderHangup(): Promise<void> {
    for (;;) {
      const observed = atomicsLoad(this.notification, 0)
      if (!this.live || this.state.readerPresence() === PipeReaders.GONE) return
      await waitChanged(this.notification, observed)
    }
  }
  waitReadable(): Promise<void> {
    return this.wait("readable")
  }
  waitWritable(): Promise<void> {
    return this.wait("writable")
  }
  private async wait(key: "readable" | "writable"): Promise<void> {
    for (;;) {
      const observed = atomicsLoad(this.notification, 0)
      const state = this.readiness()
      if (state[key] || state.hangup) return
      await waitChanged(this.notification, observed)
    }
  }
}

/** Owns a pipe until its slots close. Data moves only on the calling endpoint. */
export class PipeController {
  private readonly state: PipeState
  private stopped = false
  private readonly onClosed?: () => void
  private reportedClosed = false
  constructor(options: PipeOptions = {}, attached?: PipeEndpointHandle) {
    this.onClosed = options.onClosed
    if (attached)
      this.state = new PipeState(
        attached,
        options.allocateShared,
        options.checkActive,
        options.sharedDirectoryWake === true,
        options.interrupted,
      )
    else {
      const capacity = options.capacity ?? 65536
      const maxWriters = options.maxWriters ?? 16,
        maxReaders = options.maxReaders ?? 16
      if (
        !numberIsInteger(capacity) ||
        capacity < 8 ||
        capacity > 1 << 24 ||
        (capacity & (capacity - 1)) !== 0
      )
        throw new RangeError("pipe capacity must be a power of two between 8 and 16777216")
      if (!validLimit(maxWriters) || !validLimit(maxReaders))
        throw new RangeError("invalid pipe process limit")
      const wake = options.registry?.wake ?? options.wake ?? defaultPipeWake(options.allocateShared)
      if (!isSharedArrayBuffer(typedArrayBuffer(wake)) || typedArrayLength(wake) !== 1)
        throw new TypeError("pipe wake must be one shared int32")
      const limits = { capacity, maxWriters, maxReaders }
      const pipeId = cryptoRandomUUID()
      const parts: PipeParts = options.buffers
        ? options.buffers.acquire(limits)
        : {
            buffer: newPipeBuffer(limits, options.allocateShared, {
              kind: ProgramBufferKind.PIPE_RING,
              allocationId: pipeId,
            }),
            use: FIRST_USE,
            allocationId: pipeId,
          }
      this.state = new PipeState(
        {
          id: pipeId,
          ...(parts.allocationId !== undefined ? { allocationId: parts.allocationId } : {}),
          buffer: parts.buffer,
          use: parts.use,
          ...limits,
          wake,
          registry:
            options.registry?.handle() ??
            localPipeRegistry(maxWriters, maxReaders, wake, options.allocateShared),
          bootstrapClaim: options.bootstrapClaim,
        },
        options.allocateShared,
        options.checkActive,
        options.sharedDirectoryWake === true,
        options.interrupted,
      )
      this.state.firstCells = parts.cells
    }
    this.state.realmLocal = options.realmLocal === true
    if (this.onClosed) void this.observeClosure()
  }
  get closed(): boolean {
    return this.state.closed
  }
  get notification(): Int32Array {
    return this.state.wake
  }
  /** What every endpoint of this pipe shares, for a holder that serves the pipe's rings. */
  sharedHandle(): PipeSharedHandle {
    const registry = this.state.registry.handle()
    return {
      id: this.state.id,
      allocationId: this.state.allocationId,
      buffer: this.state.buffer,
      capacity: this.state.capacity,
      maxWriters: this.state.maxWriters,
      maxReaders: this.state.maxReaders,
      wake: this.state.wake,
      use: this.state.use,
      registry,
    }
  }
  retain(pid: number, mode: PipeDirection): PipeEndpoint {
    return this.state.retain(pid, mode)
  }
  bind(
    reservation: PipeReservation,
    lifetime: SharedArrayBuffer,
    fdflags: SharedArrayBuffer,
    descriptionId?: string,
  ): PipeEndpoint {
    return this.state.bind(reservation, lifetime, fdflags, descriptionId)
  }
  release(reservation: PipeReservation): void {
    this.state.release(reservation)
  }
  duplicate(endpoint: PipeEndpoint): PipeEndpoint {
    if (endpoint.handle().id !== this.state.id) throw new Error("endpoint belongs to another pipe")
    if (!endpoint.live) throw new Error("pipe endpoint is closed")
    return this.state.retain(
      endpoint.pid,
      endpoint.mode,
      endpoint.handle().fdflags,
      endpoint.descriptionId,
    )
  }
  revoke(pid: number): void {
    this.state.registry.revoke(pid)
    this.state.revoke(pid)
  }
  recoverReservations(owner: number): void {
    this.state.recoverReservations(owner)
  }
  acknowledgeWorkerStopped(deadImageId: number): boolean {
    return this.state.acknowledgeWorkerStopped(deadImageId)
  }
  sweepLifecycle(): void {
    if (this.stopped || this.state.disposed) return
    this.state.sweepPendingWriters()
  }
  private async observeClosure(): Promise<void> {
    while (!this.stopped) {
      const observed = atomicsLoad(this.state.wake, 0)
      this.sweepLifecycle()
      if (this.closed) break
      await waitChangedMacrotask(this.state.wake, observed)
    }
    this.reportClosed()
  }
  private reportClosed(): void {
    // Reported first: a disposed pipe's buffer may serve another pipe, so its state says nothing.
    if (this.reportedClosed || !this.closed) return
    this.reportedClosed = true
    this.onClosed?.()
  }
  dispose(): void {
    if (this.stopped) return
    this.stopped = true
    atomicsStore(this.state.control, PipeControl.DISPOSED, PipeFlag.SET)
    const rings = this.state.writers.length + this.state.readers.length
    for (let index = 0; index < rings; index++) {
      const ring =
        index < this.state.writers.length
          ? this.state.writers[index]!
          : this.state.readers[index - this.state.writers.length]!
      const pid = ring.owner
      if (pid > 0) this.state.revoke(pid)
    }
    this.state.signal()
    this.reportClosed()
  }
}

function closedEnd(): ProcessError {
  return new ProcessError(PipeErrno.BADF, "pipe endpoint is closed")
}

export function attachPipeEndpoint(
  handle: PipeEndpointHandle,
  options: Pick<
    PipeOptions,
    "allocateShared" | "checkActive" | "interrupted" | "sharedDirectoryWake"
  > = {},
): PipeEndpoint {
  const state = new PipeState(
    handle,
    options.allocateShared,
    options.checkActive,
    options.sharedDirectoryWake === true,
    options.interrupted,
  )
  const limit = handle.mode === PipeDirection.WRITE ? state.maxWriters : state.maxReaders
  if (!numberIsInteger(handle.slot) || handle.slot < 0 || handle.slot >= limit)
    throw new RangeError("invalid pipe slot")
  if (
    !numberIsInteger(handle.incarnation) ||
    handle.incarnation < 0 ||
    handle.incarnation > LAST_INCARNATION
  )
    throw new RangeError("invalid pipe incarnation")
  return new PipeEndpoint(
    state,
    handle.pid,
    handle.mode,
    handle.slot,
    handle.incarnation,
    handle.lifetime,
    handle.fdflags,
    handle.descriptionId,
  )
}
export function attachPipeController(
  handle: PipeEndpointHandle,
  options: Pick<PipeOptions, "onClosed" | "allocateShared"> = {},
): PipeController {
  return new PipeController(options, handle)
}
