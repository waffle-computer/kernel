import {
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsOr,
  mathClz32,
  mathMin,
} from "../intrinsics.ts"
import { PipeControl, PipeErrno, RING_UNOWNED } from "./control.js"
import {
  HIGH,
  LOW,
  RECORD_MASK,
  low,
  pack,
  splitWord,
  stopped,
  ticketOrder,
} from "./cursor-word.js"
import {
  SingleDrainStatus,
  WRITER_MASK_AT,
  endScatter,
  type PipeRecord,
  type Ring,
} from "./ring.js"

const SEQUENCE_AT = 24
const SELECTION_AT = 32
// The selection word: bits 0 to 16 hold a writer slot + 1 and bits 17 to 45 that ring's record
// index, which together pin one record.
const SLOT_MASK = 0x1ffff
const RECORD_SHIFT = 17
const RECORD_LOW_BITS = 15
const RECORD_LOW_MASK = (1 << RECORD_LOW_BITS) - 1
const RECORD_HIGH_MASK = RECORD_MASK >>> RECORD_LOW_BITS
const WRITER_MASK_BITS = 31
const WRITER_MASK_OVERFLOW = 1 << WRITER_MASK_BITS
/** Return value of `openBytes()` when the sole admitted writer is closed (`stopped`). */
export const SINGLE_WRITER_STOPPED = -1
/** Return value of `take()` when the sole admitted writer was stopped and empty at `takeGeneration`. */
export const TAKE_SINGLE_STOPPED_EMPTY = -0x7fff_fffe

function singleWriter(mask: number): boolean {
  return mask !== WRITER_MASK_OVERFLOW && mask !== 0 && (mask & (mask - 1)) === 0
}

function writerIndex(mask: number): number {
  return WRITER_MASK_BITS - mathClz32(mask & -mask)
}

/** The record the next bytes come from, pinned so every reader agrees on it. */
export interface PipeSource {
  ring: Ring
  record: PipeRecord
  pin: bigint
}

/**
 * The order in which readers consume the writer rings' records: oldest ticket first.
 *
 * The selection word names the record pinned last. Bytes are consumed only through that pin, and it
 * moves to another record only once its own is consumed, which the ring's cursor shows, so a reader
 * that dies leaves nothing to clean up. A reader moves it by a compare-and-swap from the word it
 * loaded before it looked for a record. Record numbers only grow, also when a slot changes hands,
 * so no value comes back (until the 29-bit counter wraps), and a swap from a pin proves that nobody
 * pinned another record since: what was found is still the pipe's oldest. That lets one read cross
 * records without a lock or a hole.
 */
export class PipeSources {
  readonly sequence: BigInt64Array
  private readonly selection: BigInt64Array
  private readonly writerMask: Int32Array
  /**
   * Bytes published since the pipe was made, modulo 2^32 (signed int32), as the last count saw
   * them. A slot keeps its cursor when it closes or changes hands, so this only grows until it
   * wraps. A ticket is taken before its bytes can be read, so tickets would announce too early.
   */
  published = 0
  /** Unread bytes observed when `openBytes()` returned `SINGLE_WRITER_STOPPED`. */
  stoppedBytes = 0
  /** Admission generation sampled before the sole stopped-empty observation. */
  stoppedGeneration = 0
  /** True when the last `take()` drained the sole admitted writer to empty. */
  drained = false
  private readonly pinnedSource: PipeSource
  constructor(
    buffer: SharedArrayBuffer,
    private readonly writers: readonly Ring[],
    private readonly control: Int32Array,
  ) {
    this.sequence = new BigInt64ArrayConstructor(buffer, SEQUENCE_AT, 1)
    this.selection = new BigInt64ArrayConstructor(buffer, SELECTION_AT, 1)
    this.writerMask = new Int32ArrayConstructor(buffer, WRITER_MASK_AT, 1)
    this.pinnedSource = {
      ring: writers[0]!,
      record: { ticket: 0n, end: 0, index: 0, remaining: 0 },
      pin: 0n,
    }
  }
  /** A writer slot is in use from now on. */
  admitWriter(slot: number): void {
    atomicsOr(this.writerMask, 0, slot < WRITER_MASK_BITS ? 1 << slot : WRITER_MASK_OVERFLOW)
  }
  /** Visit every writer slot ever admitted on this pipe. */
  forEachAdmittedWriter(visit: (ring: Ring) => void): void {
    let mask = atomicsLoad(this.writerMask, 0)
    const overflow = mask & WRITER_MASK_OVERFLOW
    for (let scan = 0; overflow ? scan < this.writers.length : mask !== 0; scan++) {
      const ring = this.writers[overflow ? scan : writerIndex(mask)]!
      mask &= mask - 1
      visit(ring)
    }
  }
  /** One publication word gives both the open bit and the byte count. A stopped sole writer
   * returns `SINGLE_WRITER_STOPPED` (saving its byte count in `stoppedBytes`) so the caller
   * still runs the EOF scan for reservations in other slots without re-reading this ring.
   * The caller validates admission across this observation. */
  openBytes(): number | undefined {
    const mask = atomicsLoad(this.writerMask, 0)
    if (!singleWriter(mask)) return undefined
    const ring = this.writers[writerIndex(mask)]!
    const consumed = low(ring.load(1))
    const published = ring.load(0)
    const written = low(published)
    this.published = written | 0
    const bytes = mathMin(ring.capacity, (written - consumed) >>> 0)
    if (stopped(published)) {
      this.stoppedBytes = bytes
      return SINGLE_WRITER_STOPPED
    }
    return bytes
  }
  /** Bytes in the writer rings. Also notes `published`. */
  queued(): number {
    let mask = atomicsLoad(this.writerMask, 0)
    const overflow = mask & WRITER_MASK_OVERFLOW
    let bytes = 0
    let total = 0
    for (let scan = 0; overflow ? scan < this.writers.length : mask !== 0; scan++) {
      const ring = this.writers[overflow ? scan : writerIndex(mask)]!
      mask &= mask - 1
      if (ring.owner === RING_UNOWNED) continue
      const consumed = low(ring.load(1))
      const published = low(ring.load(0))
      bytes += mathMin(ring.capacity, (published - consumed) >>> 0)
      total = (total + published) | 0
    }
    this.published = total
    return bytes
  }
  /**
   * Read whole records into `chunks`, oldest first, until it is full or the pipe is empty. The
   * bytes are always consecutive: it stops early if another reader of the same end takes some in
   * between. Null means the only writer was open and empty at the sampled publication. Other
   * misses and lost commits need a fresh contents check.
   */
  take(
    chunks: readonly Uint8Array[],
    wanted: number,
    reader: { readonly live: boolean },
  ): number | null {
    this.drained = false
    const generation = atomicsLoad(this.control, PipeControl.GENERATION)
    const mask = atomicsLoad(this.writerMask, 0)
    if (singleWriter(mask)) return this.takeSingleWriter(chunks, wanted, reader, generation, mask)
    if (!reader.live) return -PipeErrno.BADF
    const selection = atomicsLoad(this.selection, 0)
    const ceiling = atomicsLoad(this.sequence, 0)
    // Re-sample after the ticket ceiling: each new writer sets its bit before taking a ticket.
    const currentMask = atomicsLoad(this.writerMask, 0)
    const source = this.pinMulti(selection, ceiling, currentMask)
    if (!source) return -PipeErrno.AGAIN
    return this.drainMulti(chunks, wanted, reader, source, 0)
  }
  private takeSingleWriter(
    chunks: readonly Uint8Array[],
    wanted: number,
    reader: { readonly live: boolean },
    generation: number,
    mask: number,
  ): number | null {
    const index = writerIndex(mask)
    const ring = this.writers[index]!
    const selection = atomicsLoad(this.selection, 0)
    const record = ring.head()
    if (record === null) {
      return atomicsLoad(this.control, PipeControl.GENERATION) === generation
        ? null
        : -PipeErrno.AGAIN
    }
    if (!record) {
      if (!ring.headStoppedEmpty) return -PipeErrno.AGAIN
      if (atomicsLoad(this.control, PipeControl.GENERATION) !== generation) return -PipeErrno.AGAIN
      this.stoppedGeneration = generation
      return TAKE_SINGLE_STOPPED_EMPTY
    }
    if (atomicsLoad(this.control, PipeControl.GENERATION) !== generation) return -PipeErrno.AGAIN
    if (!reader.live) return -PipeErrno.BADF
    const pin = this.pinSingle(selection, index, record.index)
    if (pin === undefined) return -PipeErrno.AGAIN
    try {
      const taken = ring.readSingleWriter(chunks, reader, record, wanted, this.writerMask, mask)
      if (taken <= 0) return taken
      if (ring.singleStatus === SingleDrainStatus.DRAINED) {
        this.drained = true
        return taken
      }
      if (ring.singleStatus !== SingleDrainStatus.MULTI_WRITER || taken >= wanted) return taken
      const next = this.pinOldest(pin, atomicsLoad(this.sequence, 0))
      return next ? this.drainMulti(chunks, wanted, reader, next, taken) : taken
    } finally {
      endScatter()
    }
  }
  private pinSingle(selection: bigint, index: number, recordIndex: number): bigint | undefined {
    const pin = pack(
      (index + 1) | ((recordIndex & RECORD_LOW_MASK) << RECORD_SHIFT),
      recordIndex >>> RECORD_LOW_BITS,
    )
    if (pin === selection) return pin
    return atomicsCompareExchange(this.selection, 0, selection, pin) === selection ? pin : undefined
  }
  private drainMulti(
    chunks: readonly Uint8Array[],
    wanted: number,
    reader: { readonly live: boolean },
    first: PipeSource,
    alreadyTaken: number,
  ): number {
    let source: PipeSource | undefined = first
    let taken = alreadyTaken
    try {
      while (source) {
        const count = source.ring.read(chunks, reader, source.record, taken, wanted)
        if (count <= 0) return taken || count
        taken += count
        if (taken === wanted || count !== source.record.remaining) break
        const ceiling = atomicsLoad(this.sequence, 0)
        const mask = atomicsLoad(this.writerMask, 0)
        if (source.record.ticket === ceiling && singleWriter(mask)) {
          this.drained = true
          break
        }
        source = this.pinOldest(source.pin, ceiling, mask)
      }
      return taken
    } finally {
      endScatter()
    }
  }
  private pinMulti(selection: bigint, ceiling: bigint, mask: number): PipeSource | undefined {
    const words = splitWord(selection)
    const selectionLow = words[LOW]!,
      selectionHigh = words[HIGH]!
    const slot = selectionLow & SLOT_MASK
    if (!slot) return this.pinOldest(selection, ceiling, mask)
    const ring = this.writers[slot - 1]!,
      record = ring.head()
    const pinned =
      (selectionLow >>> RECORD_SHIFT) | ((selectionHigh & RECORD_HIGH_MASK) << RECORD_LOW_BITS)
    if (record?.index === pinned) return this.reuseSource(ring, record, selection)
    return this.pinOldest(selection, ceiling, mask, ring, record)
  }
  /**
   * Move the selection word from `selection`, whose record is consumed, to the oldest record with a
   * ticket up to `ceiling`. Both were loaded before any ring's head: otherwise an earlier slot
   * scanned empty could commit A before B starts, but the same scan would incorrectly choose the
   * later B. `known` is a ring whose head the caller read since.
   */
  private pinOldest(
    selection: bigint,
    ceiling: bigint,
    mask = atomicsLoad(this.writerMask, 0),
    known?: Ring,
    knownHead?: PipeRecord | null,
  ): PipeSource | undefined {
    const overflow = mask & WRITER_MASK_OVERFLOW
    let chosenRecord: PipeRecord | undefined,
      chosenIndex = 0
    for (let scan = 0; overflow ? scan < this.writers.length : mask !== 0; scan++) {
      const index = overflow ? scan : writerIndex(mask)
      mask &= mask - 1
      const ring = this.writers[index]!
      if (ring.owner === RING_UNOWNED) continue
      const record = ring === known ? knownHead : ring.head()
      if (!record || ticketOrder(record.ticket, ceiling) > 0) continue
      if (chosenRecord && ticketOrder(record.ticket, chosenRecord.ticket) >= 0) continue
      chosenRecord = record
      chosenIndex = index
    }
    if (!chosenRecord) return undefined
    return this.select(selection, chosenIndex, chosenRecord)
  }
  private select(selection: bigint, index: number, record: PipeRecord): PipeSource | undefined {
    const ring = this.writers[index]!
    const pin = pack(
      (index + 1) | ((record.index & RECORD_LOW_MASK) << RECORD_SHIFT),
      record.index >>> RECORD_LOW_BITS,
    )
    if (
      pin !== selection &&
      atomicsCompareExchange(this.selection, 0, selection, pin) !== selection
    )
      return undefined
    return this.reuseSource(ring, record, pin)
  }
  private reuseSource(ring: Ring, record: PipeRecord, pin: bigint): PipeSource {
    this.pinnedSource.ring = ring
    this.pinnedSource.record = record
    this.pinnedSource.pin = pin
    return this.pinnedSource
  }
}
