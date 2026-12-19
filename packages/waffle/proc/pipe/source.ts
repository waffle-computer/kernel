import {
  BigInt64ArrayConstructor,
  Int32ArrayConstructor,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsOr,
  mathClz32,
  mathMin,
} from "../intrinsics.ts"
import { PipeErrno, RING_UNOWNED } from "./control.js"
import { RECORD_MASK, high, low, pack, ticketOrder } from "./cursor-word.js"
import { WRITER_MASK_AT, endScatter, type PipeRecord, type Ring } from "./ring.js"

const SEQUENCE_AT = 24
const SELECTION_AT = 32
// The selection word: bits 0 to 16 hold a writer slot + 1 and bits 17 to 45 that ring's record
// index, which together pin one record. Bit 62 says the relay reads.
const SLOT_MASK = 0x1ffff
const RECORD_SHIFT = 17
const RECORD_LOW_BITS = 15
const RECORD_LOW_MASK = (1 << RECORD_LOW_BITS) - 1
const RECORD_HIGH_MASK = RECORD_MASK >>> RECORD_LOW_BITS
const RELAY_HIGH = 1 << 30
const RELAY = 1n << 62n

const WRITER_MASK_BITS = 31
const WRITER_MASK_OVERFLOW = 1 << WRITER_MASK_BITS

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
  /** `relayed` runs when a direct read finds that the pipe switched to the relay. */
  constructor(
    buffer: SharedArrayBuffer,
    private readonly writers: readonly Ring[],
    private readonly relayed: () => void,
  ) {
    this.sequence = new BigInt64ArrayConstructor(buffer, SEQUENCE_AT, 1)
    this.selection = new BigInt64ArrayConstructor(buffer, SELECTION_AT, 1)
    this.writerMask = new Int32ArrayConstructor(buffer, WRITER_MASK_AT, 1)
  }
  /** Whether the pipe switched to the relay, perhaps by a reader that stopped halfway. */
  get relaying(): boolean {
    return (high(atomicsLoad(this.selection, 0)) & RELAY_HIGH) !== 0
  }
  startRelaying(): void {
    atomicsOr(this.selection, 0, RELAY)
  }
  /** A writer slot is in use from now on. */
  admitWriter(slot: number): void {
    atomicsOr(this.writerMask, 0, slot < WRITER_MASK_BITS ? 1 << slot : WRITER_MASK_OVERFLOW)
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
   * between. Returns the byte count, or `-EAGAIN` once the pipe is empty: a read that got nothing
   * because another one was faster tries again, since an edge-triggered watch reports the bytes
   * that are left only once. `wanted` is the length of `chunks`.
   */
  take(chunks: readonly Uint8Array[], wanted: number, supervisor: boolean): number {
    for (;;) {
      const source = this.pin(supervisor)
      if (!source) return -PipeErrno.AGAIN
      const taken = this.takeFrom(source, chunks, wanted, supervisor)
      if (taken > 0 || !source.ring.readPast(source.record)) return taken
    }
  }
  /** `take`, from the record `pin` returned on. */
  takeFrom(
    first: PipeSource,
    chunks: readonly Uint8Array[],
    wanted: number,
    supervisor: boolean,
  ): number {
    let source: PipeSource | undefined = first
    let taken = 0
    while (source) {
      const count: number = source.ring.read(chunks, supervisor, source.record, taken, wanted)
      if (count <= 0) break
      taken += count
      if (taken === wanted || count !== source.record.remaining || this.isNewest(source)) break
      source = this.pinOldest(source.pin, atomicsLoad(this.sequence, 0))
    }
    endScatter()
    return taken || -PipeErrno.AGAIN
  }
  /**
   * Nothing was written after `source`, so it is all the writer rings hold. A ticket is issued
   * before its record is published, so this holds only while one writer slot was ever used: that
   * ring's writes are serialized, so no older ticket can still be on its way.
   */
  isNewest(source: PipeSource): boolean {
    if (source.record.ticket !== atomicsLoad(this.sequence, 0)) return false
    const mask = atomicsLoad(this.writerMask, 0)
    return mask !== WRITER_MASK_OVERFLOW && mask !== 0 && (mask & (mask - 1)) === 0
  }
  /** Pin the oldest record, or return the one pinned already. */
  pin(supervisor: boolean): PipeSource | undefined {
    for (;;) {
      const selection = atomicsLoad(this.selection, 0)
      const source = this.pinFrom(selection, supervisor)
      // Nothing found, though another reader moved the word meanwhile: look from where it is now.
      if (source || atomicsLoad(this.selection, 0) === selection) return source
    }
  }
  private pinFrom(selection: bigint, supervisor: boolean): PipeSource | undefined {
    const selectionLow = low(selection),
      selectionHigh = high(selection)
    if (!supervisor && selectionHigh & RELAY_HIGH) {
      this.relayed()
      return undefined
    }
    const ceiling = atomicsLoad(this.sequence, 0)
    const slot = selectionLow & SLOT_MASK
    if (!slot) return this.pinOldest(selection, ceiling)
    const ring = this.writers[slot - 1]!,
      record = ring.head()
    const pinned =
      (selectionLow >>> RECORD_SHIFT) | ((selectionHigh & RECORD_HIGH_MASK) << RECORD_LOW_BITS)
    if (record?.index === pinned) return { ring, record, pin: selection }
    return this.pinOldest(selection, ceiling, ring, record)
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
    known?: Ring,
    knownHead?: PipeRecord,
  ): PipeSource | undefined {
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
      const record = ring === known ? knownHead : ring.head()
      if (!record || ticketOrder(record.ticket, ceiling) > 0) continue
      if (chosenRecord && ticketOrder(record.ticket, chosenRecord.ticket) >= 0) continue
      chosen = ring
      chosenRecord = record
      chosenIndex = index
    }
    if (!chosen || !chosenRecord) return undefined
    const pin = pack(
      (chosenIndex + 1) | ((chosenRecord.index & RECORD_LOW_MASK) << RECORD_SHIFT),
      (chosenRecord.index >>> RECORD_LOW_BITS) | (high(selection) & RELAY_HIGH),
    )
    if (atomicsCompareExchange(this.selection, 0, selection, pin) !== selection) return undefined
    return { ring: chosen, record: chosenRecord, pin }
  }
}
