import {
  cryptoRandomUUID,
  objectHasOwn,
  scheduleTimeout,
  arrayFrom,
  isSharedArrayBuffer,
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  NumberConstructor,
  numberIsInteger,
  mathMax,
  mathAbs,
  atomicsAdd,
  mathClz32,
  atomicsCompareExchange,
  atomicsExchange,
  atomicsLoad,
  atomicsNotify,
  atomicsOr,
  atomicsStore,
  atomicsWait,
  workerWrites,
  typedArrayBuffer,
  pipePause,
  typedArrayLength,
} from "./intrinsics.ts"
import type { Readiness, Stream } from "../core/descriptors.js"
import type { KernelEndpoint } from "../core/filesystem.js"
import { RIGHT_FD_READ, RIGHT_FD_WRITE } from "../core/rights.js"
import { PipeDirection, SlotKind } from "../core/slot-kind.js"
import { PollEvent } from "../core/wasi/poll-event.js"
import { pipePollState } from "../core/wasi/poll-state.js"
import { PipeDelivery } from "./pipe/delivery.js"
import { ProcessError } from "./types.js"
import {
  clearPipeReservation,
  enterPipeReservation,
  pipeReservationOwner,
  requireBootstrapClaim,
  type BootstrapClaimed,
} from "../core/control/bootstrap-claim.ts"
import {
  ENDPOINT_CELL_BYTES,
  NO_DEMAND,
  NO_STAGED,
  PIPE_CLOSED_GENERATION,
  PipeControl,
  PipeErrno,
  PipeFlag,
  PipeLifetime,
  type PipeLifetimeState,
  RING_UNOWNED,
  RingRefs,
  defaultPipeWake,
  waitChanged,
  notify,
  allocatePipeBuffer,
  validLimit,
} from "./pipe/control.js"
import { RECORD_MASK, high, low, pack, recordCounter, ticketOrder } from "./pipe/cursor-word.js"
import {
  type PipePublicationRegistry,
  attachPipePublicationRegistry,
  type PipePublicationRegistryHandle,
} from "./pipe/registry.js"
import {
  HEADER,
  WRITER_MASK_AT,
  EPOCH_NEEDS_SWEEP,
  LAST_INCARNATION,
  RECLAIMING,
  Section,
  incarnationOf,
  activeSections,
  Ring,
  RingBindKind,
  type PipeRecord,
  checkPipeLayout,
  length,
  newPipeBuffer,
  pipeSpace,
} from "./pipe/ring.js"
import {
  FIRST_USE,
  lifetimeOpen,
  lifetimeWord,
  servesUse,
  type PipeBufferSource,
  type PipeCells,
  type PipeEndCells,
  type PipeParts,
} from "./pipe/reuse.js"
import { availableBytes, ringFind, ringForEach, ringReduce, ringSome } from "./pipe/ring-list.js"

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

export interface PipeOptions extends BootstrapClaimed {
  /** Each process owns one bounded ring. Capacity must be a power of two. */
  capacity?: number
  maxWriters?: number
  maxReaders?: number
  /** Share this word across a process service so one poll can wait on unrelated descriptors. */
  wake?: Int32Array
  /** Worker-created pipes leave relay ownership to the supervisor. */
  relay?: "auto" | "manual"
  /** Service-wide canonical cursors let an authorized killer revoke unknown descendant pipes. */
  registry?: PipePublicationRegistry
  /** Supervisor lifecycle callback after every reference/reservation is gone. */
  onClosed?(): void
  /** Guest stop/fatal check run before blocking in `PipeEndpoint.read`/`write`. */
  checkActive?(): void
  /** Nonconsuming signal-pending probe; interrupts blocking pipe read/write with `-EINTR`. */
  interrupted?(): boolean
  /** True when `wake` is the process directory wake word notified on job stop. */
  sharedDirectoryWake?: boolean
  /** Where a Worker that uses the buffers of its closed pipes again gets them. */
  buffers?: PipeBufferSource
  /** Realm-local accounting hook. Never placed in cloneable endpoint handles. */
  allocateShared?: (length: number) => SharedArrayBuffer
  /**
   * Only this realm maps the pipe, so no page serves it to the kernel: its ends hand the kernel
   * no ring and release their own references on close.
   */
  realmLocal?: boolean
  /** How an automatic relay yields one task after its own progress. Defaults to
   * setTimeout(0), which browsers clamp to 4 ms when nested; page relays pass a
   * message-channel yield so a pipeline is not paced at 4 ms per write. */
  relayYield?: () => Promise<void>
  /**
   * Writers may return after every writer has closed, as on a FIFO: the relay restarts a held
   * reader's stopped delivery when one does. Without it, a stopped delivery is final.
   */
  reopenable?: boolean
}
/** Structured-cloneable capability. Transfer preserves one reference; forProcess/duplicate
 * reserve new references. Slot incarnations fence supported operations after reuse.
 */
export interface PipeEndpointHandle extends BootstrapClaimed {
  /** SAB wrappers change identity when cloned; this stable id identifies the underlying pipe. */
  id: string
  buffer: SharedArrayBuffer
  capacity: number
  maxWriters: number
  maxReaders: number
  wake: Int32Array
  pid: number
  mode: PipeDirection
  slot: number
  incarnation: number
  lifetime: SharedArrayBuffer
  /** Shared by every inherited/duplicated reference to this open description. */
  fdflags: SharedArrayBuffer
  /** Stable open-description id minted once per new `fdflags` cell and preserved on transfer. */
  descriptionId?: string
  registry?: PipePublicationRegistryHandle
  /** Which of the buffer's pipes this is: a program uses the buffer of a closed pipe again. */
  use: number
}

/**
 * One reference a spawn reserved on the child's ring before the child has a lifetime cell.
 * Plain data, so it crosses realms; whoever holds it consumes it once, by bind or release.
 */
export interface PipeReservation {
  readonly pipeId: string
  readonly pid: number
  readonly mode: PipeDirection
  readonly slot: number
  readonly incarnation: number
}
/** What every endpoint of one pipe shares: enough to reserve, bind and release its ends. */
export type PipeSharedHandle = Pick<
  PipeEndpointHandle,
  "id" | "buffer" | "capacity" | "maxWriters" | "maxReaders" | "wake" | "registry" | "use"
>

/** `PipeState.reserveHolder`: the home slot refuses a reopen for now; wait and try again. */
export const REOPEN_REFUSED: unique symbol = Symbol("reopen refused")
const RELAY_SELECTION = 1n << 62n
const RELAY_HIGH = 1 << 30

function openWriter(ring: Ring): boolean {
  return ring.owner !== RING_UNOWNED && !ring.closed
}

/** Longest single sleep, in milliseconds, of a reader waiting for a relay handoff to end. The
 * handoff's end notifies the generation word, so this only bounds one wait, not the scan. */
const HANDOFF_WAIT = 1
/** False once `Atomics.wait` has refused to block this thread (a browser page): such a reader
 * spins on the generation word instead. */
let handoffWaits = true
/** Let the relay handoff that left the generation word at `seen` finish. */
function awaitHandoff(generation: Int32Array, seen: number): void {
  if (!handoffWaits) return
  try {
    atomicsWait(generation, 0, seen, HANDOFF_WAIT)
  } catch (error) {
    // A supervised Worker can block. A failed resume is an image unwind.
    if (workerWrites) throw error
    handoffWaits = false
  }
}

const WRITER_MASK_BITS = 31
const WRITER_MASK_OVERFLOW = 1 << WRITER_MASK_BITS

const PIPE_CLOSED_GEN_MASK = 0x00ff_ffff
const PIPE_CLOSED_GEN_SHIFT = 5
const PipeClosedBit = {
  DISPOSED: 1,
  EOF: 2,
  READER_HANGUP: 4,
  HAS_READERS: 8,
  HIDE_HANGUP: 0x1000_0000,
} as const

function writerIndex(mask: number): number {
  return WRITER_MASK_BITS - mathClz32(mask & -mask)
}

/**
 * One pipe's rings, reservations and relay state over its shared buffer: what its endpoints, its
 * controller and every `SharedPipe` view of it read and change.
 */
export class PipeState {
  readonly control: Int32Array
  readonly handoff: Int32Array
  readonly sequence: BigInt64Array
  readonly selection: BigInt64Array
  private readonly writerMask: Int32Array
  readonly writers: Ring[]
  readonly readers: Ring[]
  readonly capacity: number
  readonly maxWriters: number
  readonly maxReaders: number
  readonly buffer: SharedArrayBuffer
  readonly use: number
  readonly id: string
  readonly wake: Int32Array
  readonly registry?: PipePublicationRegistry
  private readonly bootstrap?: Int32Array
  readonly reservationOwner: number
  private lastReader = 0
  private lastWriter?: Ring
  /** The last `writableEdges`, and whether the next writable scan is one whatever happened. */
  private readonly writeEdge = { count: 0, due: false, attempts: 0, consumed: 0 }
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
      | "buffer"
      | "capacity"
      | "maxWriters"
      | "maxReaders"
      | "wake"
      | "registry"
      | "bootstrapClaim"
      | "use"
    >,
    private readonly allocateShared: (length: number) => SharedArrayBuffer = allocatePipeBuffer,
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
    this.registry = handle.registry ? attachPipePublicationRegistry(handle.registry) : undefined
    this.capacity = handle.capacity
    this.maxWriters = handle.maxWriters
    this.maxReaders = handle.maxReaders
    this.wake = handle.wake
    this.control = new Int32ArrayConstructor(this.buffer, 0, 6)
    this.sequence = new BigInt64ArrayConstructor(this.buffer, 24, 1)
    this.selection = new BigInt64ArrayConstructor(this.buffer, 32, 1)
    this.writerMask = new Int32ArrayConstructor(this.buffer, WRITER_MASK_AT, 1)
    this.handoff = new Int32ArrayConstructor(this.buffer, 40, 1)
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
    this.readers = arrayFrom(
      readerSlots,
      (_, slot) =>
        new Ring(space, HEADER + (this.maxWriters + slot) * ringBytes, -1, wake, this.registry),
    )
  }
  /** An exhausted pool takes back pages earlier laps left behind, for example by a reader
   * stopped between its consuming CAS and its release, and wakes anyone waiting for one. */
  private scavenge(): boolean {
    let freed = false
    for (let index = 0; index < this.writers.length + this.readers.length; index++) {
      const ring =
        index < this.writers.length
          ? this.writers[index]!
          : this.readers[index - this.writers.length]!
      pipePause("scavenge.ring")
      if (ring.sweep(false)) freed = true
    }
    if (freed) this.signal()
    return freed
  }
  get relay(): boolean {
    return atomicsLoad(this.control, PipeControl.RELAY) !== PipeFlag.CLEAR
  }
  get disposed(): boolean {
    return atomicsLoad(this.control, PipeControl.DISPOSED) !== PipeFlag.CLEAR
  }
  /** What an epoll scan, which has no endpoint of its own, waits on. Read on every turn, so
   * disposing the pipe releases a scan whose supervisor died inside a move. */
  get live(): boolean {
    return !this.disposed
  }
  get closed(): boolean {
    for (;;) {
      const generation = atomicsLoad(this.control, PipeControl.GENERATION)
      if (generation === PIPE_CLOSED_GENERATION) {
        // The retiring realm may have stopped before releasing every cell: finish for it.
        if (this.registry && !this.readers[this.readers.length - 1]!.retired) this.retireCells()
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
  /** Retire the pipe if no slot is alive. The one winning CAS releases its registry cells:
   * every endpoint is then dead, and an operation still running holds the cells it uses. */
  private retireIdle(generation: number): boolean {
    if (generation === 0) return false
    let alive = false
    for (let index = 0; index < this.writers.length + this.readers.length; index++) {
      const ring =
        index < this.writers.length
          ? this.writers[index]!
          : this.readers[index - this.writers.length]!
      const pid = ring.owner
      const reader = index >= this.writers.length
      if (
        reader
          ? this.readerPending(ring)
          : pid &&
            (pid === RECLAIMING || !this.registry?.isRevoked(mathAbs(pid))) &&
            (pid < 0 ? !ring.closed : ring.references > 0)
      ) {
        alive = true
        break
      }
    }
    if (alive) return false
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
  /** After a close: retire a registry-backed pipe now if that was its last live slot, so its
   * cells return even when no relay or broker is watching it. */
  settle(): boolean {
    return this.registry !== undefined && this.closed
  }
  /** Idempotent, so any realm may finish a retirement another realm began. It goes in ring
   * order, and the last reader's consumed cursor is the last one it retires. */
  private retireCells(): void {
    if (!this.registry) return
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
  readerAlive(ring: Ring): boolean {
    const pid = ring.owner
    return pid > 0 && ring.references > 0 && !this.registry?.isRevoked(pid)
  }
  hasReaders(): boolean {
    // Check the reader found alive last time before scanning every slot.
    if (this.readerAlive(this.readers[this.lastReader]!)) return true
    for (let index = 0; index < this.readers.length; index++) {
      if (!this.readerAlive(this.readers[index]!)) continue
      this.lastReader = index
      return true
    }
    return false
  }
  /** A reservation or reclaiming slot may still publish a reader after the last close. */
  readerHangup(): boolean {
    const epoch = atomicsLoad(this.control, PipeControl.READER_EPOCH)
    const generation = atomicsLoad(this.control, PipeControl.GENERATION)
    if (ringSome(this.readers, (ring) => this.readerPending(ring))) return false
    if (
      atomicsLoad(this.control, PipeControl.GENERATION) === generation &&
      atomicsLoad(this.control, PipeControl.READER_EPOCH) === epoch
    )
      return true
    this.signal()
    return false
  }
  /**
   * Slot-independent, pipe-wide `epoll` readiness and keyed epochs (`inSeq = writeSeq`,
   * `outSeq = times the write end became writable`, `errHupSeq = pipe-wide closed/hangup/gen bits`).
   */
  epollState(rights: bigint, fifo?: PipeEpollFifoOptions): PipeEpollReadiness {
    const hideHangup = fifo?.hideHangup === true
    const canRead = (rights & RIGHT_FD_READ) !== 0n
    const canWrite = (rights & RIGHT_FD_WRITE) !== 0n
    let mask = 0
    let inSeq = 0
    let outSeq = 0
    const disposed = this.disposed
    const attempts = low(atomicsLoad(this.sequence, 0))
    const gen = atomicsLoad(this.control, PipeControl.GENERATION) & PIPE_CLOSED_GEN_MASK
    let bits = 0
    if (disposed) bits |= PipeClosedBit.DISPOSED
    if (this.eof()) bits |= PipeClosedBit.EOF
    if (this.readerHangup()) bits |= PipeClosedBit.READER_HANGUP
    if (this.hasReaders()) bits |= PipeClosedBit.HAS_READERS
    const errHupSeq =
      ((gen << PIPE_CLOSED_GEN_SHIFT) | bits) ^ (hideHangup ? PipeClosedBit.HIDE_HANGUP : 0)

    if (canRead) {
      const nbytes = this.readEpollBytes(disposed)
      const rawHangup = this.readEpollHangup(nbytes)
      const hangup = hideHangup ? false : rawHangup
      const readable = nbytes > 0 || hangup
      mask |= pipePollState(rights & RIGHT_FD_READ, {
        readable,
        writable: false,
        hangup,
        nbytes: nbytes > 0 ? nbytes : 0,
      })
      inSeq = low(atomicsLoad(this.sequence, 0))
    }

    if (canWrite) {
      const { anyFull, consumed } = this.writerEpollStats()
      const readers = this.hasReaders()
      const rawHangup = disposed || (!readers && this.readerHangup())
      const hangup = hideHangup ? false : rawHangup
      const writeMask = pipePollState(rights & RIGHT_FD_WRITE, {
        readable: false,
        writable: (readers || hangup) && !disposed && !anyFull,
        hangup,
        nbytes: 0,
      })
      mask |= canRead ? writeMask & PollEvent.POLLOUT : writeMask
      // Not `hangup`: whether a watch hides it must not look like a change of the pipe.
      outSeq = this.writableEdges((readers || rawHangup) && !anyFull, attempts, consumed)
    }

    return { mask, inSeq, outSeq, errHupSeq }
  }

  private readEpollBytes(disposed: boolean): number {
    if (disposed) return -1
    if (this.relay) return this.relayAvailable(this)
    return this.queued()
  }

  private readEpollHangup(nbytes: number): boolean {
    if (nbytes < 0) return true
    if (this.relay) return nbytes === 0 && this.relayDrained(this)
    return this.eof()
  }

  /** Whether a live writer's ring is full, and the sum of every ring's consumed cursor. A slot that
   * was ever owned keeps an owner, so one without has no bytes to count. */
  private writerEpollStats(): { readonly anyFull: boolean; readonly consumed: number } {
    let anyFull = false
    let consumed = 0
    for (let i = 0; i < this.readers.length; i++) {
      const ring = this.readers[i]!
      if (ring.owner !== RING_UNOWNED) consumed = (consumed + low(ring.load(1))) | 0
    }
    for (let i = 0; i < this.writers.length; i++) {
      const ring = this.writers[i]!
      const pid = ring.owner
      if (pid === RING_UNOWNED) continue
      consumed = (consumed + low(ring.load(1))) | 0
      const liveWriter =
        pid > 0 && ring.references > 0 && !ring.closed && !this.registry?.isRevoked(pid)
      if (liveWriter && !ring.writable) anyFull = true
    }
    return { anyFull, consumed }
  }

  /**
   * How many times a scan found the write end writable again. Linux wakes writers only when a read
   * makes room in a full pipe, so a read of a pipe with room is no new edge. A pipe that filled
   * and drained between two scans was never seen full: bytes written to and read from it since the
   * last edge stand for that. `attempts` and `consumed` were read before `writable`.
   */
  private writableEdges(writable: boolean, attempts: number, consumed: number): number {
    const edge = this.writeEdge
    if (!writable) {
      edge.due = true
      return edge.count
    }
    if (!edge.due && (attempts === edge.attempts || consumed === edge.consumed)) return edge.count
    edge.due = false
    edge.attempts = attempts
    edge.consumed = consumed
    edge.count = (edge.count + 1) | 0
    return edge.count
  }

  private readerPending(ring: Ring): boolean {
    const pid = ring.owner
    if (pid === RECLAIMING) return !ring.abandoned
    if (pid === 0 || this.registry?.isRevoked(mathAbs(pid))) return false
    return pid < 0 || ring.references > 0
  }
  eof(): boolean {
    const generation = atomicsLoad(this.control, PipeControl.GENERATION)
    const writer = ringFind(this.writers, openWriter)
    if (writer) {
      this.lastWriter = writer
      return false
    }
    // A child can reserve or reopen an earlier, already-scanned slot
    // before its parent closes a later slot. Validate the admission epoch so those two
    // observations cannot manufacture EOF while a reserved writer is still alive.
    if (atomicsLoad(this.control, PipeControl.GENERATION) !== generation) {
      // Return AGAIN instead of spinning. Wake the caller even when the overlapping
      // handoff already completed (and sent its last notification) inside this scan.
      this.signal()
      return false
    }
    return true
  }
  queued(): number {
    let mask = atomicsLoad(this.writerMask, 0)
    if (mask & WRITER_MASK_OVERFLOW) return availableBytes(this.writers)
    let bytes = 0
    while (mask) {
      const ring = this.writers[writerIndex(mask)]!
      if (ring.owner !== RING_UNOWNED) bytes += ring.available
      mask &= mask - 1
    }
    return bytes
  }
  /** Bytes in writer rings, staged by the relay and in delivery rings. Readers must validate
   * the handoff generation because only the supervisor knows when these bytes are moving. */
  relayTotal(): number {
    return (
      this.queued() +
      mathMax(0, atomicsLoad(this.control, PipeControl.STAGED)) +
      availableBytes(this.readers)
    )
  }
  /** A reader can see the last close before the supervisor stops delivery. Check writers first
   * so a final write cannot follow the byte count. A reopen invalidates the observation. Only
   * once every writer has closed does `reader` wait for a move to end, also in a nonblocking
   * read, as Linux's `pipe_read` takes the pipe mutex under O_NONBLOCK: the supervisor publishes
   * bytes before it uncounts them, so a reader that already took the last ones would otherwise
   * get AGAIN at end of file. */
  relayDrained(reader: { readonly live: boolean }): boolean {
    // Remember only where to look. A slot may close or change hands between a read and a poll.
    if (this.lastWriter && openWriter(this.lastWriter)) return false
    const generation = atomicsLoad(this.control, PipeControl.GENERATION)
    return (
      this.eof() &&
      this.relayAvailable(reader) === 0 &&
      atomicsLoad(this.control, PipeControl.GENERATION) === generation
    )
  }
  /** `relayTotal` for `reader`, read as one snapshot. The generation word is odd while the
   * supervisor moves bytes between the places it sums, and changes with every move. A scan that
   * overlaps a move could count the moving bytes twice, or pair a ring's cursors from either
   * side of it, so the reader waits for the move to end and scans again. Moves are short and
   * synchronous, and the supervisor never waits on a reader inside one. A supervisor that dies
   * inside a move leaves the word odd, so the scan returns -1 once `reader` is dead, for
   * example after the host disposes the pipe (disposal notifies the word). */
  relayAvailable(reader: { readonly live: boolean }): number {
    for (;;) {
      const before = atomicsLoad(this.handoff, 0)
      if (before & 1) {
        if (!reader.live) return -1
        awaitHandoff(this.handoff, before)
        continue
      }
      const total = this.relayTotal()
      if (atomicsLoad(this.handoff, 0) === before) return total
      if (!reader.live) return -1
    }
  }
  source(supervisor: boolean): { ring: Ring; record: PipeRecord; pin: bigint } | undefined {
    // Selection: bit 62 relay mode, bits 17 to 45 the pinned record, bits 0 to 16 slot + 1.
    const selection = atomicsLoad(this.selection, 0)
    const selectionLow = low(selection),
      selectionHigh = high(selection)
    const relayHigh = selectionHigh & RELAY_HIGH,
      relay = relayHigh ? RELAY_SELECTION : 0n
    if (!supervisor && relayHigh) {
      this.switchToRelay()
      return undefined
    }
    const selected = (selectionLow & 0x1ffff) - 1
    if (selected >= 0) {
      const ring = this.writers[selected]!,
        record = ring.head()
      const pinned = ((selectionLow >>> 17) | ((selectionHigh & 0x3fff) << 15)) & RECORD_MASK
      if (record?.index === pinned) return { ring, record, pin: selection }
      // A reader may die after consuming the last byte but before releasing its pin.
      // Canonical consumption makes stale pins helpable without that reader's cleanup.
      if (atomicsCompareExchange(this.selection, 0, selection, relay) === selection)
        return this.source(supervisor)
      return undefined
    }
    // Exclude tickets issued after the scan begins: otherwise an earlier slot scanned empty
    // could commit A before B starts, but the same scan would incorrectly choose later B.
    const ceiling = atomicsLoad(this.sequence, 0)
    // A first claim publishes its bit before it can issue a ticket. Sample after the ceiling.
    let mask = atomicsLoad(this.writerMask, 0)
    const overflow = mask & WRITER_MASK_OVERFLOW
    let chosen: Ring | undefined,
      chosenRecord: PipeRecord | undefined,
      chosenIndex = 0
    for (let scan = 0; overflow ? scan < this.writers.length : mask !== 0; scan++) {
      const index = overflow ? scan : writerIndex(mask)
      mask &= mask - 1
      const ring = this.writers[index]!
      if (ring.owner === RING_UNOWNED) continue
      const record = ring.head()
      if (!record || ticketOrder(record.ticket, ceiling) > 0) continue
      if (chosenRecord && ticketOrder(record.ticket, chosenRecord.ticket) >= 0) continue
      chosen = ring
      chosenRecord = record
      chosenIndex = index
    }
    if (!chosen || !chosenRecord) return undefined
    const pin = pack(
      (chosenIndex + 1) | ((chosenRecord.index & 0x7fff) << 17),
      (chosenRecord.index >>> 15) | relayHigh,
    )
    if (atomicsCompareExchange(this.selection, 0, relay, pin) !== relay) return undefined
    return { ring: chosen, record: chosenRecord, pin }
  }
  consume(
    source: { ring: Ring; record: PipeRecord; pin: bigint },
    chunks: readonly Uint8Array[],
    supervisor: boolean,
  ): number {
    const result = source.ring.read(chunks, supervisor, source.record.index)
    // A successful read that ends the pinned record has moved its ring's head.
    const moved =
      result > 0
        ? result === source.record.remaining
        : source.ring.head()?.index !== source.record.index
    if (moved) atomicsCompareExchange(this.selection, 0, source.pin, source.pin & RELAY_SELECTION)
    return result
  }
  /** A stopped reader can leave the selection bit set before publishing relay mode.
   * The next direct read or supervisor pump can finish the same one-way switch. */
  relayReady(): boolean {
    if (this.relay) return true
    if (!(atomicsLoad(this.selection, 0) & RELAY_SELECTION)) return false
    this.switchToRelay()
    return true
  }
  switchToRelay(): void {
    if (this.relay) return
    atomicsOr(this.selection, 0, RELAY_SELECTION)
    // Revoke the old direct consumer's lease BEFORE publishing relay mode. A delayed direct
    // read cannot advance a ring's cursor after the supervisor takes over consumption.
    ringForEach(this.writers, (ring) => ring.freezeForRelay())
    atomicsStore(this.control, PipeControl.RELAY, PipeFlag.SET)
    this.signal()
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
      this.registry?.isRevoked(pid) ||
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
      !this.registry?.isRevoked(pid)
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
    this.settle()
    this.signalLifecycle()
  }
  private dropReference(ring: Ring, mode: PipeDirection): void {
    for (;;) {
      const refs = ring.references
      if (refs <= 0) return
      if (atomicsCompareExchange(ring.refs, 0, refs, refs - 1) !== refs) continue
      if (refs === 1) this.freezeRing(ring, mode)
      return
    }
  }
  private freezeRing(ring: Ring, mode: PipeDirection): void {
    ring.freezeWriter()
    if (mode !== PipeDirection.READ) return
    ring.freezeReader()
    if (!this.relay) ringForEach(this.writers, (source) => source.freezeReader())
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
      const own = owner === pid ? this.claimOwn(ring, pid) : undefined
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
        `pipe ${mode} process limit reached: ${rings.length} slots are ${mode === PipeDirection.READ ? "live, unread, busy" : "live, busy"} or incarnation-exhausted`,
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
      // Both sides publish identity before checking the other side. Concurrent first reader
      // and writer reservations cannot both miss registering the direct consumer's lease.
      // No producer can publish bytes until its reservation has returned the endpoint.
      if (mode === PipeDirection.WRITE && !this.relay) {
        const reader = ringFind(this.readers, (candidate) => this.readerAlive(candidate))
        if (reader) this.writers[slot]!.bind(reader.owner, RingBindKind.CONSUMED)
      }
      if (mode === PipeDirection.READ) this.bindReader(pid)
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
   * closed; `REOPEN_REFUSED` while a section or a closed reader's unrecovered bytes hold the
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
    ring: Ring,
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
    if (
      mode === PipeDirection.READ &&
      (ring.available !== 0 || recordCounter(ring.load(1)) !== recordCounter(ring.load(0)))
    )
      return REOPEN_REFUSED
    const reservation = ring.beginReservation(this.reservationOwner, holder)
    if (reservation === undefined) return REOPEN_REFUSED
    try {
      return (
        this.reclaimReserved(ring, holder, incarnation, holder, mode, this.refreezeHolder) ??
        REOPEN_REFUSED
      )
    } catch (error) {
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
    return ring.owner === holder && ring.references > 0 && !this.registry?.isRevoked(holder)
  }
  /** Back to the state the holder's last release left: owner set, cursors stopped, and the
   * reference word untouched, so a revocation that raced the reopen stands. */
  private readonly refreezeHolder = (ring: Ring, holder: number, mode: PipeDirection): void => {
    ring.freezeWriter()
    if (mode === PipeDirection.READ) ring.freezeReader()
    atomicsStore(ring.pid, 0, holder)
    this.signalLifecycle()
  }
  private bindReader(pid: number): void {
    if (ringSome(this.readers, (ring) => ring.owner > 0 && ring.owner !== pid)) this.switchToRelay()
    if (this.relay) return
    ringForEach(this.writers, (source) => {
      if (source.owner > 0) source.bind(pid, RingBindKind.CONSUMED)
    })
  }
  private claimOwn(ring: Ring, pid: number): number | undefined {
    const { incarnation, mode: section } = ring.enterCurrent(this.reservationOwner)
    try {
      if (ring.owner !== pid) return undefined
      this.addReference(ring)
      return incarnation
    } finally {
      ring.leave(section)
    }
  }
  private addReference(ring: Ring): void {
    for (;;) {
      const refs = ring.references
      if (refs <= 0) throw new Error("pipe endpoint is closed")
      if (atomicsCompareExchange(ring.refs, 0, refs, refs + 1) === refs) return
    }
  }
  private claimFresh(ring: Ring, pid: number, mode: PipeDirection, slot: number): boolean {
    const reservation = ring.beginReservation(this.reservationOwner, pid)
    if (reservation === undefined) return false
    try {
      if (atomicsCompareExchange(ring.pid, 0, RING_UNOWNED, -pid) !== RING_UNOWNED) return false
      // Never clear a bit. A closed or reclaimed writer may still have committed records.
      if (mode === PipeDirection.WRITE)
        atomicsOr(this.writerMask, 0, slot < WRITER_MASK_BITS ? 1 << slot : WRITER_MASK_OVERFLOW)
      this.occupy(ring, pid, mode)
      return true
    } catch (error) {
      this.abandon(ring, pid, mode)
      throw error
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  private reclaim(ring: Ring, pid: number, mode: PipeDirection): number | undefined {
    const owner = ring.owner
    const epoch = atomicsLoad(ring.epoch, 0)
    const incarnation = incarnationOf(low(epoch))
    if (owner <= 0 || activeSections(low(epoch), high(epoch)) || incarnation === LAST_INCARNATION)
      return undefined
    if (!ring.closed || (ring.references > 0 && !this.registry?.isRevoked(owner))) return undefined
    // Writers append after old committed records. The consumer keeps its cursor and pin;
    // counted sections exclude old producers even when committed bytes remain.
    if (
      mode === PipeDirection.READ &&
      (ring.available !== 0 || recordCounter(ring.load(1)) !== recordCounter(ring.load(0)))
    )
      return undefined
    const reservation = ring.beginReservation(this.reservationOwner, pid)
    if (reservation === undefined) return undefined
    try {
      return this.reclaimReserved(ring, owner, incarnation, pid, mode, this.abandon)
    } finally {
      ring.releaseReservation(reservation)
    }
  }
  private advanceReserved(ring: Ring, owner: number, incarnation: number): boolean {
    if (atomicsCompareExchange(ring.pid, 0, owner, RECLAIMING) !== owner) return false
    if (!ring.advance(incarnation)) {
      atomicsStore(ring.pid, 0, owner)
      this.signalLifecycle()
      return false
    }
    return true
  }
  private reclaimReserved(
    ring: Ring,
    owner: number,
    incarnation: number,
    pid: number,
    mode: PipeDirection,
    failed: (ring: Ring, pid: number, mode: PipeDirection) => void,
  ): number | undefined {
    if (!this.advanceReserved(ring, owner, incarnation)) return undefined
    try {
      pipePause("reclaim.advanced")
      // The advanced incarnation fences every earlier producer and the new one is not
      // admitted yet, so pages a stopped writer or reader left behind can all go now.
      ring.sweep(true)
      atomicsStore(ring.refs, 0, RingRefs.NONE)
      atomicsStore(ring.demand, 0, NO_DEMAND)
      ring.reopen(pid, RingBindKind.PUBLISHED)
      if (mode === PipeDirection.READ) ring.reopen(pid, RingBindKind.CONSUMED)
      atomicsStore(ring.pid, 0, -pid)
      if (mode === PipeDirection.READ) this.switchToRelay()
      this.occupy(ring, pid, mode)
      return incarnation + 1
    } catch (error) {
      failed(ring, pid, mode)
      throw error
    }
  }
  private occupy(ring: Ring, pid: number, mode: PipeDirection): void {
    this.admit()
    ring.bind(pid, RingBindKind.PUBLISHED)
    if (mode === PipeDirection.READ) ring.bind(pid, RingBindKind.CONSUMED)
    else if (!this.relay) {
      const reader = ringFind(this.readers, (candidate) => this.readerAlive(candidate))
      if (reader) ring.bind(reader.owner, RingBindKind.CONSUMED)
    }
    if (this.registry?.isRevoked(pid)) throw new Error("pipe process is revoked")
    if (atomicsCompareExchange(ring.refs, 0, RingRefs.NONE, RingRefs.FIRST) !== RingRefs.NONE)
      throw new Error("pipe process is revoked")
    atomicsStore(ring.pid, 0, pid)
  }
  private readonly abandon = (ring: Ring, pid: number, mode: PipeDirection): void => {
    ring.freezeWriter()
    if (mode === PipeDirection.READ) ring.freezeReader()
    atomicsStore(ring.refs, 0, RingRefs.FROZEN)
    atomicsStore(ring.pid, 0, pid)
    this.signalLifecycle()
  }
  private revokeRing(ring: Ring, pid: number, readers: boolean): void {
    const { mode: section } = ring.enterCurrent(this.reservationOwner)
    try {
      if (mathAbs(ring.owner) !== pid || ring.references < 0) return
      ring.freezeWriter()
      if (readers) {
        ring.freezeReader()
        if (!this.relay) ringForEach(this.writers, (source) => source.freezeReader())
      }
      atomicsExchange(ring.refs, 0, RingRefs.FROZEN)
    } finally {
      ring.leave(section)
    }
  }
  revoke(pid: number, mode?: PipeDirection): void {
    const revokeRings = (rings: readonly Ring[], readers: boolean): void => {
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
      // Only the relay can recover an unread delivery. Keep its incarnation and cursors.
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
    for (let index = 0; index < this.writers.length; index++)
      this.sweepPendingWriter(this.writers[index]!)
  }
  private finishAbandonedRelease(ring: Ring, mode: PipeDirection, incarnation: number): void {
    const owner = ring.owner
    if (owner <= 0 || ring.references !== RingRefs.NONE || ring.closed) return
    const section = ring.enter(incarnation, this.reservationOwner)
    if (section === Section.NONE) return
    try {
      if (ring.owner === owner && ring.references === RingRefs.NONE && !ring.closed)
        this.freezeRing(ring, mode)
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
    if (!ring.closed || (ring.references > 0 && !this.registry?.isRevoked(owner))) return
    this.sweepAbandonedWriter(ring, owner, incarnation)
  }
  private sweepAbandonedWriter(ring: Ring, owner: number, incarnation: number): void {
    const reservation = ring.beginReservation(this.reservationOwner, owner, true)
    if (reservation === undefined) return
    try {
      // A reclaim may have won before the reservation. Never advance its replacement.
      const lo = low(atomicsLoad(ring.epoch, 0))
      if (!(lo & EPOCH_NEEDS_SWEEP) || ring.owner !== owner || incarnationOf(lo) !== incarnation)
        return
      if (!this.advanceReserved(ring, owner, incarnation)) return
      try {
        ring.sweep(true)
      } finally {
        atomicsStore(ring.pid, 0, owner)
      }
    } finally {
      ring.releaseReservation(reservation)
      this.signal()
    }
  }
  recoverReservations(owner: number): void {
    const writers = ringReduce(
      this.writers,
      0,
      (count, ring) => count + NumberConstructor(ring.recoverReservation(owner, false)),
    )
    const readers = ringReduce(
      this.readers,
      0,
      (count, ring) => count + NumberConstructor(ring.recoverReservation(owner, true)),
    )
    if (writers || readers) this.signalLifecycle()
  }
}

/** A reference to one reading/writing process's endpoint, usable directly or after cloning its
 * handle into a worker. Duplicated descriptors should share one OpenDescription as usual.
 */
export class PipeEndpoint implements Stream {
  readonly kind = "pipe" as const
  readonly notification: Int32Array
  /** The kernel allocates a pipe end's endpoint id when it installs the slot. */
  readonly kernelEndpoint: KernelEndpoint
  private readonly lifetime: Int32Array
  private readonly flags: Int32Array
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
            posted: undefined,
            kernelWrites: false,
          },
          hold: () => this.holdRing(),
        }
    this.lifetime = new Int32ArrayConstructor(lifetime)
    this.flags = new Int32ArrayConstructor(fdflags, 0, 1)
  }
  private get ring(): Ring {
    return (this.mode === PipeDirection.WRITE ? this.state.writers : this.state.readers)[this.slot]!
  }
  get live(): boolean {
    return (
      !this.state.disposed &&
      lifetimeOpen(atomicsLoad(this.lifetime, 0), this.state.use) &&
      this.ring.incarnation === this.incarnation &&
      this.ring.references > 0 &&
      !this.state.registry?.isRevoked(this.pid)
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
      registry: this.state.registry?.handle(),
      use: this.state.use,
    }
  }
  forProcess(pid: number): PipeEndpoint {
    if (!this.live) throw new Error("pipe endpoint is closed")
    return pid === this.pid
      ? this
      : this.state.retain(
          pid,
          this.mode,
          typedArrayBuffer(this.flags) as SharedArrayBuffer,
          this.descriptionId,
        )
  }
  retainSuccessor(): PipeEndpoint {
    if (!this.live) throw new Error("pipe endpoint is closed")
    return this.state.retain(
      this.pid,
      this.mode,
      typedArrayBuffer(this.flags) as SharedArrayBuffer,
      this.descriptionId,
    )
  }
  inherit(pid: number): PipeEndpoint {
    return this.forProcess(pid)
  }
  revoke(): void {
    this.state.registry?.revoke(this.pid)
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
    if (!this.moveLifetime(owner, PipeLifetime.CLOSED)) return
    this.state.releaseSlot(this.mode, this.slot, this.incarnation)
  }
  /** False when the end was not `from`, or its cell serves an end of a later pipe. */
  private moveLifetime(from: PipeLifetimeState, to: PipeLifetimeState): boolean {
    const word = lifetimeWord(this.state.use, from)
    const next = lifetimeWord(this.state.use, to)
    return atomicsCompareExchange(this.lifetime, 0, word, next) === word
  }
  tryWrite(chunks: readonly Uint8Array[]): number {
    if (this.mode !== PipeDirection.WRITE || !this.live) return -PipeErrno.BADF
    if (!length(chunks)) return 0
    if (!this.state.hasReaders())
      return this.state.readerHangup() ? -PipeErrno.PIPE : -PipeErrno.AGAIN
    const result = this.ring.write(
      chunks,
      () => this.live,
      this.state.sequence,
      this.incarnation,
      this.state.reservationOwner,
    )
    if (result > 0) this.state.signal()
    return result
  }
  tryRead(chunks: readonly Uint8Array[]): number {
    if (this.mode !== PipeDirection.READ || !this.live) return -PipeErrno.BADF
    if (!length(chunks)) return 0
    if (this.state.relay) return this.readDelivery(chunks)
    const source = this.state.source(false)
    if (source) {
      const result = this.state.consume(source, chunks, false)
      if (result > 0) {
        this.state.signal()
        return result
      }
    }
    if (this.state.relay) return this.tryRead(chunks)
    return this.state.eof() && this.state.queued() === 0 ? 0 : -PipeErrno.AGAIN
  }

  private readDelivery(chunks: readonly Uint8Array[]): number {
    const section = this.ring.enter(this.incarnation, this.state.reservationOwner)
    if (section === Section.NONE) return -PipeErrno.BADF
    try {
      if (!this.live) return -PipeErrno.BADF
      const result = this.ring.read(chunks)
      if (result > 0) this.state.signal()
      if (result === -PipeErrno.AGAIN) {
        if (this.state.relayDrained(this)) return 0
        if (this.ring.request(length(chunks))) this.state.signal()
      }
      return result
    } finally {
      this.ring.leave(section)
    }
  }

  /** Wake the relay to pump: a reader met a stopped delivery while a writer is open again. */
  requestDelivery(): void {
    if (this.state.relay) this.state.signal()
  }

  read(chunks: readonly Uint8Array[]): number {
    return this.block(() => this.tryRead(chunks))
  }
  write(chunks: readonly Uint8Array[]): number {
    return this.block(() => this.tryWrite(chunks))
  }
  private block(operation: () => number): number {
    for (;;) {
      const observed = atomicsLoad(this.notification, 0)
      this.state.checkActive?.()
      const result = operation()
      if (result !== -PipeErrno.AGAIN) return result
      if (this.state.interrupted?.()) return -PipeErrno.INTR
      if (this.state.sharedDirectoryWake) atomicsWait(this.notification, 0, observed)
      else atomicsWait(this.notification, 0, observed, 10)
    }
  }
  readiness(): Readiness {
    if (!this.live) return this.closedReadiness()
    if (this.mode === PipeDirection.WRITE) {
      const readers = this.state.hasReaders()
      const hangup = !readers && this.state.readerHangup()
      const readiness = {
        readable: false,
        writable: (readers || hangup) && this.ring.writable,
        hangup,
        nbytes: 0,
      }
      if (!hangup) return readiness
      // Guest-only stdio grants both directions. Preserve Preview 1's hangup while
      // reporting the lost reader as POLLERR on this write end, even when full.
      const poll = readiness.writable ? PollEvent.POLLOUT | PollEvent.POLLERR : PollEvent.POLLERR
      return { ...readiness, poll }
    }
    const nbytes = this.state.relay ? this.state.relayAvailable(this) : this.state.queued()
    if (nbytes < 0) return this.closedReadiness()
    const hangup = this.state.relay
      ? this.ring.closed || (nbytes === 0 && this.state.relayDrained(this))
      : this.state.eof()
    return { readable: nbytes > 0 || hangup, writable: false, hangup, nbytes }
  }
  private closedReadiness(): Readiness {
    return { readable: this.mode === PipeDirection.READ, writable: false, hangup: true, nbytes: 0 }
  }
  async waitReaderHangup(): Promise<void> {
    for (;;) {
      const observed = atomicsLoad(this.notification, 0)
      if (!this.live || this.state.readerHangup()) return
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
      if (state[key] || state.hangup) {
        // An earlier EAGAIN may have posted relay demand while bytes are still staged for a
        // different reader. Yield an actual task before retrying; resolved-promise polling
        // must not starve the supervisor's bounded relay task.
        if (
          key === "readable" &&
          this.mode === PipeDirection.READ &&
          this.state.relay &&
          !this.ring.available &&
          atomicsLoad(this.ring.demand, 0) > NO_DEMAND &&
          !state.hangup
        ) {
          await new Promise<void>((resolve) => scheduleTimeout(resolve, 0))
        }
        return
      }
      await waitChanged(this.notification, observed)
    }
  }
}

/** Supervisor control plane. Source and delivery rings are in a bounded shared directory, so
 * synchronous fd_read sees newly inherited writers without needing MessagePort dispatch.
 * Rings page their storage from one pool per pipe, so the defaults reserve about 266 KB per
 * pipe whatever the slot count; see pipeReservationBytes(). Atomic writes are at most
 * PIPE_BUF bytes (or capacity in tiny configured rings). Reuse advances a
 * finite incarnation only after all synchronous mutations of the old incarnation leave.
 */
export class PipeController {
  private readonly state: PipeState
  private stopped = false
  private ownsRelay = false
  private runningRelay = false
  private delivery?: PipeDelivery
  private readonly onClosed?: () => void
  private readonly relayYield?: () => Promise<void>
  private readonly reopenable: boolean
  private reportedClosed = false
  constructor(options: PipeOptions = {}, attached?: PipeEndpointHandle) {
    this.onClosed = options.onClosed
    this.reopenable = options.reopenable === true
    // Guest code creates option objects too; an inherited getter must never see one.
    this.relayYield = objectHasOwn(options, "relayYield") ? options.relayYield : undefined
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
      const parts: PipeParts = options.buffers
        ? options.buffers.acquire(limits)
        : { buffer: newPipeBuffer(limits, options.allocateShared), use: FIRST_USE }
      this.state = new PipeState(
        {
          id: cryptoRandomUUID(),
          buffer: parts.buffer,
          use: parts.use,
          ...limits,
          wake,
          registry: options.registry?.handle(),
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
    if (options.relay !== "manual") this.startRelay()
  }
  get closed(): boolean {
    return this.state.closed
  }
  get mode(): "direct" | "relay" {
    return this.state.relay ? "relay" : "direct"
  }
  get notification(): Int32Array {
    return this.state.wake
  }
  /** What every endpoint of this pipe shares, for a holder that serves the pipe's rings. */
  sharedHandle(): PipeSharedHandle {
    const registry = this.state.registry?.handle()
    return {
      id: this.state.id,
      buffer: this.state.buffer,
      capacity: this.state.capacity,
      maxWriters: this.state.maxWriters,
      maxReaders: this.state.maxReaders,
      wake: this.state.wake,
      use: this.state.use,
      ...(registry ? { registry } : {}),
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
    this.state.registry?.revoke(pid)
    this.state.revoke(pid)
  }
  recoverReservations(owner: number): void {
    this.state.recoverReservations(owner)
  }
  acknowledgeWorkerStopped(deadImageId: number): boolean {
    return this.state.acknowledgeWorkerStopped(deadImageId)
  }
  /** Bounded supervisor batch. Only an actual empty read posts demand; readiness never
   * reserves bytes. One outstanding delivery keeps a source record's unread tail ahead of
   * later writes. Its canonical consumption cursor decides the guest/reclaimer CAS winner.
   */
  pumpRelay(): void {
    if (this.stopped || this.state.disposed) return
    // Registry revocation wakes the supervisor even while the pipe is still direct.
    this.state.sweepPendingWriters()
    if (!this.state.relayReady()) return
    this.claimRelay()
    this.delivery ??= new PipeDelivery(this.state, this.reopenable)
    this.delivery.pump()
  }
  private claimRelay(): void {
    if (this.ownsRelay) return
    if (
      atomicsCompareExchange(
        this.state.control,
        PipeControl.SUPERVISOR,
        PipeFlag.CLEAR,
        PipeFlag.SET,
      ) !== PipeFlag.CLEAR
    )
      throw new Error("pipe already has a relay supervisor")
    this.ownsRelay = true
  }
  startRelay(): void {
    if (this.runningRelay || this.stopped) return
    this.claimRelay()
    this.runningRelay = true
    void this.serviceRelay()
  }
  private async serviceRelay(): Promise<void> {
    const signal = this.state.wake
    while (!this.stopped && !this.closed) {
      const observed = atomicsLoad(signal, 0)
      this.pumpRelay()
      if (this.stopped || this.closed) break
      // Our own progress causes one extra pass, then the fixed-point pump emits no changes.
      // Registry revocation has no pipe address, so registry-backed relays use the service word.
      if (atomicsLoad(signal, 0) !== observed) {
        // A microtask-only loop starves kill/exit MessagePort tasks under continuous traffic.
        await (this.relayYield?.() ?? new Promise<void>((resolve) => scheduleTimeout(resolve, 0)))
        continue
      }
      await waitChanged(signal, observed)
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
    this.delivery = undefined
    atomicsStore(this.state.control, PipeControl.STAGED, NO_STAGED)
    atomicsStore(this.state.control, PipeControl.DISPOSED, PipeFlag.SET)
    // A reader may be waiting out a handoff this pipe's supervisor never finishes.
    atomicsNotify(this.state.handoff, 0)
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
  options: Pick<PipeOptions, "relay" | "onClosed" | "allocateShared" | "relayYield"> = {},
): PipeController {
  return new PipeController(options, handle)
}

export interface PipeEpollFifoOptions {
  readonly hideHangup: boolean
}

export interface PipeEpollReadiness {
  readonly mask: number
  readonly inSeq: number
  readonly outSeq: number
  readonly errHupSeq: number
}
