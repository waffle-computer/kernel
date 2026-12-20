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
import { RECORD_MASK, high, low, pack, stopped, ticketOrder } from "./cursor-word.js"
import { WRITER_MASK_AT, endScatter, type PipeRecord, type Ring } from "./ring.js"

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

function singleWriter(mask: number): boolean {
  return mask !== WRITER_MASK_OVERFLOW && mask !== 0 && (mask & (mask - 1)) === 0
}

function writerIndex(mask: number): number {
  return WRITER_MASK_BITS - mathClz32(mask & -mask)
}

/** The record the next bytes come from, pinned so every reader agrees on it. */
export interface PipeSource {
  readonly ring: Ring
  readonly record: PipeRecord
  readonly pin: bigint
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
   * Bytes published since the pipe was made, modulo 2^32, as the last `queued` saw them. A slot
   * keeps its cursor when it closes or changes hands, so this only grows until it wraps. A ticket
   * is taken before its bytes can be read, so the ticket count would announce them too early.
   */
  published = 0
  constructor(
    buffer: SharedArrayBuffer,
    private readonly writers: readonly Ring[],
    private readonly control: Int32Array,
  ) {
    this.sequence = new BigInt64ArrayConstructor(buffer, SEQUENCE_AT, 1)
    this.selection = new BigInt64ArrayConstructor(buffer, SELECTION_AT, 1)
    this.writerMask = new Int32ArrayConstructor(buffer, WRITER_MASK_AT, 1)
  }
  /** A writer slot is in use from now on. */
  admitWriter(slot: number): void {
    atomicsOr(this.writerMask, 0, slot < WRITER_MASK_BITS ? 1 << slot : WRITER_MASK_OVERFLOW)
  }
  /** One publication word gives both the open bit and the byte count. A
   * stopped writer still needs the EOF scan for reservations in other slots.
   * The caller validates admission across this observation. */
  openBytes(): number | undefined {
    const mask = atomicsLoad(this.writerMask, 0)
    if (!singleWriter(mask)) return undefined
    const ring = this.writers[writerIndex(mask)]!
    const consumed = low(ring.load(1))
    const published = ring.load(0)
    if (stopped(published)) return undefined
    this.published = low(published)
    return mathMin(ring.capacity, (this.published - consumed) >>> 0)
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
   * between. Null means the only writer was open and empty at the sampled
   * publication. Other misses and lost commits need a fresh contents check.
   */
  take(
    chunks: readonly Uint8Array[],
    wanted: number,
    reader: { readonly live: boolean },
  ): number | null {
    let source = this.pin()
    if (source === null) return null
    if (!source) return -PipeErrno.AGAIN
    let taken = 0
    try {
      while (source) {
        const count = source.ring.read(chunks, reader, source.record, taken, wanted)
        if (count <= 0) return taken || count
        taken += count
        if (taken === wanted || count !== source.record.remaining || this.isNewest(source)) break
        source = this.pinOldest(source.pin, atomicsLoad(this.sequence, 0))
      }
      return taken
    } finally {
      endScatter()
    }
  }
  /**
   * Nothing was written after `source`, so it is all the writer rings hold. A ticket is issued
   * before its record is published, so this holds only while one writer slot was ever used: that
   * ring's writes are serialized, so no older ticket can still be on its way.
   */
  private isNewest(source: PipeSource): boolean {
    if (source.record.ticket !== atomicsLoad(this.sequence, 0)) return false
    return singleWriter(atomicsLoad(this.writerMask, 0))
  }
  /** The mask only gains bits. A sole open writer's empty head covers the
   * whole pipe if no new end was admitted during the scan. A moving pin,
   * late ticket or unavailable record instead falls back to contents(). */
  private pin(): PipeSource | null | undefined {
    const selection = atomicsLoad(this.selection, 0)
    const ceiling = atomicsLoad(this.sequence, 0)
    const generation = atomicsLoad(this.control, PipeControl.GENERATION)
    // Sample after the ticket ceiling. Each new writer sets its bit before taking a ticket.
    const mask = atomicsLoad(this.writerMask, 0)
    if (singleWriter(mask)) {
      const index = writerIndex(mask)
      const ring = this.writers[index]!
      const record = ring.head()
      if (record === null && atomicsLoad(this.control, PipeControl.GENERATION) === generation)
        return null
      if (!record || ticketOrder(record.ticket, ceiling) > 0) return undefined
      return this.select(selection, index, record)
    }
    const selectionLow = low(selection),
      selectionHigh = high(selection)
    const slot = selectionLow & SLOT_MASK
    if (!slot) return this.pinOldest(selection, ceiling, mask)
    const ring = this.writers[slot - 1]!,
      record = ring.head()
    const pinned =
      (selectionLow >>> RECORD_SHIFT) | ((selectionHigh & RECORD_HIGH_MASK) << RECORD_LOW_BITS)
    if (record?.index === pinned) return { ring, record, pin: selection }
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
    if (atomicsCompareExchange(this.selection, 0, selection, pin) !== selection) return undefined
    return { ring, record, pin }
  }
}
