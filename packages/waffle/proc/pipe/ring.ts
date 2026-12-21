import type { ProgramBufferMeta, SharedControlAllocator } from "../../memory/control.js"
import {
  BigInt64ArrayConstructor,
  isInstance,
  Int32ArrayConstructor,
  mathCeil,
  mathMin,
  mathMax,
  Uint8ArrayConstructor,
  Uint32ArrayConstructor,
  atomicsAdd,
  atomicsCompareExchange,
  atomicsLoad,
  atomicsOr,
  mathClz32,
  atomicsStore,
  objectFreeze,
  pipePause,
  sharedArrayBufferByteLength,
  typedArrayCopy,
  typedArrayFill,
  typedArrayLength,
} from "../intrinsics.ts"
import { ProcessError } from "../types.js"
import type { PipeEndpointHandle, PipeOptions, PipeSharedHandle } from "./handles.js"
import { PipeDirection } from "../../core/slot-kind.js"
import { PipeErrno, RingRefs, allocatePipeBuffer } from "./control.js"
import {
  ALLOCATED,
  HIGH,
  LOW,
  RECORD_MASK,
  STOP,
  high,
  low,
  pack,
  recordCounter,
  splitWord,
  stopped,
} from "./cursor-word.js"
import { BUFFER_USE_AT } from "./reuse.js"
import {
  CELL_INDEX,
  CELL_TAG_SHIFT,
  CURSOR_OFFSET,
  CURSOR_STRIDE,
  CellWord,
  type PipePublicationRegistry,
} from "./registry.js"

// Pipe control words (0-23), write sequence (24), source selection (32), short-read
// counter (40), layout word (44), writer mask (48) and which pipe the buffer serves
// (52, see reuse.ts).
export const WRITER_MASK_AT = 48
export const HEADER = 56
/** Bump with any change to the pipe header or ring layout. Version 1 was the unversioned
 * 40-byte header, which had no layout word. */
const PIPE_LAYOUT_VERSION = 10
const LAYOUT_MAGIC = 0x5750_0000 // "WP"
const LAYOUT_AT = 44
export const RING_HEADER = 48
export const RING_EPOCH_AT = 40
// A single CAS fences both the incarnation and the image whose sections can be recovered.
// Low half: anonymous sections, contention, producer, incarnation and pending sweep.
export const OTHER_SECTION_MASK = 0x3f
export const EPOCH_CONTENDED = 0x40
export const EPOCH_WRITING = 0x80
export const INCARNATION_SHIFT = 8
const INCARNATION_MASK = 0x7fffff
export const LAST_INCARNATION = INCARNATION_MASK
export const EPOCH_NEEDS_SWEEP = 0x80000000
// High half: bootstrap image id, its section count and ownership of the producer bit.
const EPOCH_OWNER_MASK = 0x0fffffff
const EPOCH_OWNER_COUNT_SHIFT = 28
const EPOCH_OWNER_COUNT_MASK = 0x7
const OWNER_SECTION = 1 << EPOCH_OWNER_COUNT_SHIFT
const EPOCH_OWNER_WRITING = 0x80000000
const WRITE_SPINS = 64
export const Section = objectFreeze({ NONE: 0, OWNER: 1, OTHER: 2, BUSY: 3 } as const)
export type HeldSection = typeof Section.OWNER | typeof Section.OTHER
type SectionMode = HeldSection | typeof Section.NONE
type WriteEnterResult = SectionMode | typeof Section.BUSY

export function incarnationOf(lo: number): number {
  return (lo >>> INCARNATION_SHIFT) & INCARNATION_MASK
}
export function activeSections(lo: number, hi: number): boolean {
  return (lo & (OTHER_SECTION_MASK | EPOCH_WRITING)) !== 0 || hi !== 0
}
function addSection(lo: number, hi: number, owner: number, writing: boolean): bigint {
  if (writing) lo |= EPOCH_WRITING
  if (!owner) {
    if ((lo & OTHER_SECTION_MASK) === OTHER_SECTION_MASK)
      throw new RangeError("pipe slot active section limit reached")
    return pack(lo + 1, hi)
  }
  if (((hi >>> EPOCH_OWNER_COUNT_SHIFT) & EPOCH_OWNER_COUNT_MASK) === EPOCH_OWNER_COUNT_MASK)
    throw new RangeError("pipe image active section limit reached")
  if (writing) hi |= EPOCH_OWNER_WRITING
  return pack(lo, (hi + OWNER_SECTION) | owner)
}
export const RECLAIMING = -0x80000000
const HOST_RESERVATION = -1
const ABANDONED_RESERVATION = -1n
// Ring storage is paged, as in Linux's pipe_buffer ring: a ring keeps its full virtual
// capacity, but holds physical pages only for unread data. See docs/architecture.md.
const PAGE_LIMIT = 4096
/** POSIX's `PIPE_BUF`. A write of at most this many bytes goes in whole or not at all, so a ring is
 * writable only while a write of this many fits. A smaller ring takes its capacity instead. */
const PIPE_BUF = 4096
/** Which writes go in whole or not at all. */
export const WholeWrite = objectFreeze({
  NONE: 0,
  /** Up to `PIPE_BUF` bytes, as POSIX asks. */
  ATOMIC: 1,
  ALL: 2,
} as const)
export type WholeWrite = (typeof WholeWrite)[keyof typeof WholeWrite]
const PAGE_ENTRY_BYTES = BigInt64ArrayConstructor.BYTES_PER_ELEMENT
/** A write record: its 64-bit ticket, then its 32-bit end position. */
const RECORD_BYTES = 16
/** One record, in elements of the ticket (int64) and end (uint32) views. */
enum RecordStride {
  Tickets = 2,
  Words = 4,
}
/** Word indexes within a record, in the end view. */
enum RecordWord {
  End = 2,
}
const RECORD_PAGE_LIMIT = 64
/** Private pages per writer slot and kind: a stuck or greedy writer never starves another. */
const RESERVED_PAGES = 2
/** Bytes of one page map's reserved-page hints. A ring has two maps: payload and records. */
const HINT_BYTES = RESERVED_PAGES * Int32ArrayConstructor.BYTES_PER_ELEMENT
const PAGE_MAPS = 2
const PAGE_IDS = 0xfffe
const PAGE_ID_MASK = 0xffff
const PAGE_WRAP_SHIFT = 16
const PAGE_WRAP_MASK = 0xffff
function records(capacity: number): number {
  return mathMin(capacity, 1024)
}
function log2(power: number): number {
  return 31 - mathClz32(power)
}
function align8(value: number): number {
  return (value + 7) & ~7
}

let scratch = new Uint8ArrayConstructor(256)
function scratchFor(count: number): Uint8Array {
  if (typedArrayLength(scratch) < count)
    scratch = new Uint8ArrayConstructor(mathMax(count, typedArrayLength(scratch) * 2))
  return scratch
}
let releasePages = new Int32ArrayConstructor(16)
let releaseEntries = new BigInt64ArrayConstructor(16)
function recordRelease(count: number, page: number, entry: bigint): number {
  if (typedArrayLength(releasePages) <= count) {
    const size = mathMax(count + 1, typedArrayLength(releasePages) * 2)
    const nextPages = new Int32ArrayConstructor(size)
    const nextEntries = new BigInt64ArrayConstructor(size)
    for (let i = 0; i < count; i++) {
      nextPages[i] = releasePages[i]!
      nextEntries[i] = releaseEntries[i]!
    }
    releasePages = nextPages
    releaseEntries = nextEntries
  }
  releasePages[count] = page
  releaseEntries[count] = entry
  return count + 1
}

export interface PoolLayout {
  /** Int32 offset of the used-page count, followed by the allocation bitmap. */
  control: number
  /** Pages any ring may borrow. Ids at and above this are writer-reserved pages. */
  shared: number
  ids: number
  base: number
}
export interface PipeLayout {
  pageBytes: number
  pages: number
  recordPage: number
  recordPages: number
  ringBytes: number
  bytePool: PoolLayout
  recordPool: PoolLayout
  bytes: number
}
export type PipeLimits = Pick<PipeSharedHandle, "capacity" | "maxWriters" | "maxReaders">
/** Deterministic layout from the handle's capacity and slot counts. */
function pipeLayout(capacity: number, maxWriters: number, maxReaders: number): PipeLayout {
  const pageBytes = mathMin(PAGE_LIMIT, capacity),
    pages = capacity / pageBytes
  const recordPage = mathMin(RECORD_PAGE_LIMIT, records(capacity)),
    recordPages = records(capacity) / recordPage
  // Header, then 64-bit page entries (8-aligned, since the header is), then reserved-page hints.
  const ringBytes = align8(
    RING_HEADER + PAGE_ENTRY_BYTES * (pages + recordPages) + PAGE_MAPS * HINT_BYTES,
  )
  let at = HEADER + maxWriters * ringBytes + maxReaders * RING_HEADER
  const pool = (shared: number): PoolLayout => {
    const control = at
    at += Int32ArrayConstructor.BYTES_PER_ELEMENT * (1 + mathCeil(shared / 32))
    return { control, shared, ids: shared + RESERVED_PAGES * maxWriters, base: 0 }
  }
  const bytePool = pool(pages),
    recordPool = pool(recordPages)
  if (bytePool.ids > PAGE_IDS || recordPool.ids > PAGE_IDS)
    throw new RangeError("pipe page directory limit exceeded")
  recordPool.base = align8(at)
  bytePool.base = recordPool.base + recordPool.ids * recordPage * RECORD_BYTES
  const bytes = bytePool.base + bytePool.ids * pageBytes
  return { pageBytes, pages, recordPage, recordPages, ringBytes, bytePool, recordPool, bytes }
}
/** A new buffer for one pipe with these limits. */
export function newPipeBuffer(
  { capacity, maxWriters, maxReaders }: PipeLimits,
  allocate: SharedControlAllocator = (length) => allocatePipeBuffer(length),
  meta?: ProgramBufferMeta,
): SharedArrayBuffer {
  const buffer = allocate(pipeLayout(capacity, maxWriters, maxReaders).bytes, meta)
  stampPipeLayout(buffer)
  return buffer
}
/** Mark a new pipe buffer with this runtime's layout. */
function stampPipeLayout(buffer: SharedArrayBuffer): void {
  atomicsStore(
    new Int32ArrayConstructor(buffer, LAYOUT_AT, 1),
    0,
    LAYOUT_MAGIC | PIPE_LAYOUT_VERSION,
  )
}
/**
 * Make a returned buffer look new, apart from its ring incarnations: each moves past the last pipe's,
 * so an endpoint of that pipe is refused as one of a reclaimed slot is. Nothing can still run on the
 * old pipe, so sections a killed program left open do not count. The data pages keep their bytes,
 * which no ring maps. False, with nothing changed, once a ring has no incarnation left.
 */
export function resetPipeBuffer(
  buffer: SharedArrayBuffer,
  { capacity, maxWriters, maxReaders }: PipeLimits,
): boolean {
  const layout = pipeLayout(capacity, maxWriters, maxReaders)
  const rings = maxWriters + maxReaders
  const offset = (slot: number) =>
    HEADER +
    mathMin(slot, maxWriters) * layout.ringBytes +
    mathMax(0, slot - maxWriters) * RING_HEADER
  const epoch = (ring: number): BigInt64Array =>
    new BigInt64ArrayConstructor(buffer, offset(ring) + RING_EPOCH_AT, 1)
  for (let ring = 0; ring < rings; ring++)
    if (incarnationOf(low(atomicsLoad(epoch(ring), 0))) === LAST_INCARNATION) return false
  for (let ring = 0; ring < rings; ring++) {
    const word = epoch(ring)
    const next = incarnationOf(low(atomicsLoad(word, 0))) + 1
    atomicsStore(word, 0, pack(next << INCARNATION_SHIFT, 0))
  }
  clearBytes(buffer, 0, LAYOUT_AT)
  clearBytes(buffer, WRITER_MASK_AT, BUFFER_USE_AT)
  for (let ring = 0; ring < rings; ring++) {
    const at = offset(ring)
    clearBytes(buffer, at, at + RING_EPOCH_AT)
    clearBytes(buffer, at + RING_HEADER, offset(ring + 1))
  }
  clearBytes(buffer, offset(rings), layout.recordPool.base)
  return true
}
function clearBytes(buffer: SharedArrayBuffer, from: number, to: number): void {
  typedArrayFill(new Uint8ArrayConstructor(buffer, from, to - from), 0)
}
/** Refuse a pipe buffer another runtime build laid out: a host and a prebundled worker that
 * pin different Waffle versions would otherwise read each other's words as the wrong fields. */
export function checkPipeLayout(
  buffer: SharedArrayBuffer,
  capacity: number,
  maxWriters: number,
  maxReaders: number,
): void {
  const expected = pipeLayout(capacity, maxWriters, maxReaders).bytes
  const size = sharedArrayBufferByteLength(buffer)
  const word = size >= HEADER ? atomicsLoad(new Int32ArrayConstructor(buffer, LAYOUT_AT, 1), 0) : 0
  if (word === (LAYOUT_MAGIC | PIPE_LAYOUT_VERSION) && size >= expected) return
  const found =
    (word & 0xffff_0000) === LAYOUT_MAGIC ? `layout version ${word & 0xffff}` : "no layout version"
  throw new TypeError(
    `pipe buffer has ${found} and ${size} bytes, but this @waffle-os/runtime expects pipe ` +
      `layout version ${PIPE_LAYOUT_VERSION} and ${expected} bytes. Use the same ` +
      "@waffle-os/runtime version for the host and every bundled worker.",
  )
}
/** Bytes one pipe reserves for these limits. */
export function pipeReservationBytes(
  options: Pick<PipeOptions, "capacity" | "maxWriters" | "maxReaders"> = {},
): number {
  return pipeLayout(options.capacity ?? 65536, options.maxWriters ?? 16, options.maxReaders ?? 16)
    .bytes
}
/** Test-only: the byte offset of an endpoint's ring header in its pipe buffer. */
export function pipeRingOffset(
  handle: Pick<PipeEndpointHandle, "capacity" | "maxWriters" | "maxReaders" | "mode" | "slot">,
): number {
  const layout = pipeLayout(handle.capacity, handle.maxWriters, handle.maxReaders)
  if (handle.mode === PipeDirection.READ)
    return HEADER + handle.maxWriters * layout.ringBytes + handle.slot * RING_HEADER
  return HEADER + handle.slot * layout.ringBytes
}

/** Test-only: the buffer layout, for audits that decode page tables directly. */
export function pipeLayoutOf(
  handle: Pick<PipeEndpointHandle, "capacity" | "maxWriters" | "maxReaders">,
): PipeLayout {
  return pipeLayout(handle.capacity, handle.maxWriters, handle.maxReaders)
}
/** Test-only: shared (not writer-reserved) pages in use, for payload bytes and for records. */
export function pipeSharedPagesInUse(
  handle: Pick<PipeEndpointHandle, "buffer" | "capacity" | "maxWriters" | "maxReaders">,
): { bytes: number; records: number } {
  const layout = pipeLayout(handle.capacity, handle.maxWriters, handle.maxReaders)
  const used = (pool: PoolLayout) =>
    atomicsLoad(new Int32ArrayConstructor(handle.buffer, pool.control, 1), 0)
  return { bytes: used(layout.bytePool), records: used(layout.recordPool) }
}

/** Page allocator shared by every ring of one pipe. Bit set means the page is in use. */
class PagePool {
  readonly shared: number
  private readonly used: Int32Array
  private readonly bits: Int32Array
  private readonly lastMask: number
  constructor(
    buffer: SharedArrayBuffer,
    layout: PoolLayout,
    /** Return pages earlier laps left in any ring. True when it freed one. */
    readonly scavenge: () => boolean,
  ) {
    this.shared = layout.shared
    this.used = new Int32ArrayConstructor(buffer, layout.control, 1)
    this.bits = new Int32ArrayConstructor(
      buffer,
      layout.control + Int32ArrayConstructor.BYTES_PER_ELEMENT,
      mathCeil(layout.shared / 32),
    )
    const tail = layout.shared % 32
    this.lastMask = tail ? (1 << tail) - 1 : -1
  }
  get available(): number {
    return this.shared - atomicsLoad(this.used, 0)
  }
  /** Claim one shared page, returning its id or -1. */
  take(): number {
    if (!this.admit() && !(this.scavenge() && this.admit())) return -1
    pipePause("pool.admitted")
    // The count admitted us, so some bit is clear or about to be cleared by a returning page.
    for (;;)
      for (let index = 0; index < typedArrayLength(this.bits); index++) {
        const id = this.claim(index)
        if (id >= 0) return id
      }
  }
  private admit(): boolean {
    for (;;) {
      const used = atomicsLoad(this.used, 0)
      if (used >= this.shared) return false
      if (atomicsCompareExchange(this.used, 0, used, used + 1) === used) return true
    }
  }
  private claim(index: number): number {
    const mask = index === typedArrayLength(this.bits) - 1 ? this.lastMask : -1
    let word = atomicsLoad(this.bits, index)
    while ((~word & mask) !== 0) {
      const bit = ~word & mask & -(~word & mask)
      const previous = atomicsCompareExchange(this.bits, index, word, word | bit)
      if (previous === word) return index * 32 + 31 - mathClz32(bit)
      word = previous
    }
    return -1
  }
  give(id: number): void {
    const index = id >>> 5,
      bit = 1 << (id & 31)
    let word = atomicsLoad(this.bits, index)
    for (;;) {
      const previous = atomicsCompareExchange(this.bits, index, word, word & ~bit)
      if (previous === word) break
      word = previous
    }
    atomicsAdd(this.used, 0, -1)
    pipePause("pool.given")
  }
}

/** PageMap.judge verdicts. */
const KEEP = 0,
  FREE = 1,
  RETAG = 2
/** One ring's virtual pages for payload bytes or write records. All reads and updates use
 * the full 64-bit entry, keeping physical id + 1 (low bits 0..15, 0 = unmapped), wrap epoch
 * (low bits 16..31) and lap (high half) together. The lap uses every cursor bit above the ring
 * offset, and the wrap epoch advances whenever a page's lap wraps or is remapped at or below its
 * previous lap.
 *
 * The producer maps or retags a page before copying into it. A consumer snapshots each entry
 * before its committing CAS and clears only that exact entry afterward, so a stalled release or
 * unfenced sweep cannot clear a later mapping even after counter wrap with the same physical id.
 */
class PageMap {
  private readonly pageMask: number
  private readonly lapMask: number
  private readonly wrapMask: number
  foundPage = 0
  foundEntry = NO_ENTRY
  constructor(
    private readonly entries: BigInt64Array,
    private readonly hints: Int32Array,
    private readonly pool: PagePool,
    /** First writer-reserved physical id. */
    private readonly reserved: number,
    private readonly unitShift: number,
    private readonly spanShift: number,
    counterBits: number,
  ) {
    this.pageMask = typedArrayLength(entries) - 1
    this.lapMask = 2 ** (counterBits - spanShift) - 1
    this.wrapMask = counterBits === 32 ? -1 : (1 << counterBits) - 1
  }
  private id(page: number): number {
    return low(atomicsLoad(this.entries, page)) & PAGE_ID_MASK
  }
  private page(position: number): number {
    return (position >>> this.unitShift) & this.pageMask
  }
  private lap(position: number): number {
    return (position >>> this.spanShift) & this.lapMask
  }
  private wrap(position: number): number {
    return this.wrapMask === -1 ? position >>> 0 : position & this.wrapMask
  }
  /** The physical page holding a committed unit, or -1 when this view is stale. The producer
   * may already have retagged that page for the next lap; its earlier-lap bytes stay put. */
  find(position: number): number {
    const page = this.page(position)
    const words = splitWord(atomicsLoad(this.entries, page))
    const id = words[LOW]! & PAGE_ID_MASK,
      tag = words[HIGH]!
    if (!id) return -1
    const lap = this.lap(position)
    if (tag !== lap && tag !== ((lap + 1) & this.lapMask)) return -1
    return id - 1
  }
  /** Like `find`, and also records `foundPage` and `foundEntry` (the exact entry that owns this
   * lap, inverting a concurrent producer retag for `tagBack` symmetry) for post-commit release. */
  findExpected(position: number): number {
    const page = this.page(position)
    const entry = atomicsLoad(this.entries, page)
    const words = splitWord(entry)
    const lowWord = words[LOW]!,
      id = lowWord & PAGE_ID_MASK,
      tag = words[HIGH]!
    if (!id) return -1
    const lap = this.lap(position)
    if (tag === lap) {
      this.foundPage = page
      this.foundEntry = entry
      return id - 1
    }
    if (tag !== ((lap + 1) & this.lapMask)) return -1
    const wrap = lowWord >>> PAGE_WRAP_SHIFT
    const prevWrap = tag === 0 ? (wrap - 1) & PAGE_WRAP_MASK : wrap
    this.foundPage = page
    this.foundEntry = pack((prevWrap << PAGE_WRAP_SHIFT) | id, lap)
    return id - 1
  }
  /** Producer: map the single page holding `position` and return its physical id, or -1. */
  ensureOne(position: number): number {
    const at = this.wrap(position)
    return this.mapId(at, true)
  }
  /** Producer: map pages for [position, position + count). Returns the units now mapped. */
  ensure(position: number, count: number): number {
    const unit = 1 << this.unitShift
    let covered = 0
    while (covered < count) {
      const at = this.wrap(position + covered)
      const room = unit - (at & (unit - 1))
      if (this.mapId(at, covered + room >= count) < 0) break
      covered += room
    }
    return mathMin(covered, count)
  }
  private mapId(position: number, last: boolean): number {
    const page = this.page(position),
      lap = this.lap(position)
    for (;;) {
      const entry = atomicsLoad(this.entries, page)
      const words = splitWord(entry)
      const lowWord = words[LOW]!,
        id = lowWord & PAGE_ID_MASK,
        tag = words[HIGH]!
      pipePause("map.loaded")
      if (id && tag === lap) return id - 1
      const prevWrap = lowWord >>> PAGE_WRAP_SHIFT
      const wrap = lap <= tag ? (prevWrap + 1) & PAGE_WRAP_MASK : prevWrap
      if (!id) return this.allocate(page, lap, wrap, last)
      // The previous lap still owns it: keep the page unless its consumer frees it first.
      const next = pack((wrap << PAGE_WRAP_SHIFT) | id, lap)
      if (atomicsCompareExchange(this.entries, page, entry, next) === entry) return id - 1
    }
  }
  /** The page a write ends in prefers a reserved page, so an idle writer holds no shared page. */
  private allocate(page: number, lap: number, wrap: number, last: boolean): number {
    let id = last ? this.takeReserved(page) : -1
    if (id < 0) id = this.pool.take()
    // A failed take may have scavenged this ring's own reserved pages; look again.
    if (id < 0) id = this.takeReserved(page)
    if (id < 0) return -1
    atomicsStore(this.entries, page, pack((wrap << PAGE_WRAP_SHIFT) | (id + 1), lap))
    return id
  }
  private takeReserved(page: number): number {
    for (let slot = 0; slot < RESERVED_PAGES; slot++) {
      if (this.reservedBusy(slot)) continue
      atomicsStore(this.hints, slot, page + 1)
      return this.reserved + slot
    }
    return -1
  }
  private reservedBusy(slot: number): boolean {
    const hint = atomicsLoad(this.hints, slot)
    return hint !== 0 && this.id(hint - 1) === this.reserved + slot + 1
  }
  /** Restore the invariant that every page outside the unread window [consumed, published) is
   * free, whatever path left one mapped: a failed write, a reader stopped between its CAS and
   * release(), or a slot reused before anyone looked. Returns whether it freed a page.
   *
   * Each virtual page is judged by its next occurrence at or after the page holding the
   * consumer's cursor. An entry tagged for an earlier lap holds only consumed data and goes in
   * every mode: a producer retagging it races this CAS on the same entry. Entries for the
   * current lap (or the next, when the producer has wrapped into the page being read) stay
   * unless `fenced` says no producer can be writing; then only pages touching unread data stay.
   *
   * Unfenced, each entry is judged against a cursor read after the entry, so the cursor is never
   * older than the mapping it judges. If the entry changes before the CAS, the CAS fails; if it
   * doesn't, the consumer has only moved further past it. Fenced, nothing new is mapped, and a
   * cursor read once up front can only be behind, which keeps more. */
  sweep(consumedAt: () => number, published: number, fenced: boolean): boolean {
    let consumed = consumedAt()
    let freed = false
    for (let page = 0; page < typedArrayLength(this.entries); page++) {
      const entry = atomicsLoad(this.entries, page)
      const words = splitWord(entry)
      const lowWord = words[LOW]!,
        id = lowWord & PAGE_ID_MASK,
        tag = words[HIGH]!
      if (!id) continue
      if (!fenced) consumed = consumedAt()
      pipePause("sweep.entry")
      const verdict = this.judge(page, tag, consumed, published, fenced)
      if (verdict === KEEP) continue
      const released =
        verdict === RETAG
          ? this.tagBack(page, entry, lowWord, tag, consumedAt, published)
          : this.clear(page, entry)
      freed = released || freed
    }
    return freed
  }
  /** Tag an aborted write's page back to its own lap. A reader that passed the page before
   * this CAS saw the later tag and skipped it in release(), so judge it again against a cursor
   * read after the CAS and free it if the reader is already past. Returns whether it freed. */
  private tagBack(
    page: number,
    entry: bigint,
    lowWord: number,
    tag: number,
    consumedAt: () => number,
    published: number,
  ): boolean {
    const id = lowWord & PAGE_ID_MASK
    const wrap = lowWord >>> PAGE_WRAP_SHIFT
    const lap = (tag - 1) & this.lapMask
    const prevWrap = tag === 0 ? (wrap - 1) & PAGE_WRAP_MASK : wrap
    const retagged = pack((prevWrap << PAGE_WRAP_SHIFT) | id, lap)
    pipePause("sweep.retag")
    if (atomicsCompareExchange(this.entries, page, entry, retagged) !== entry) return false
    if (this.judge(page, lap, consumedAt(), published, true) !== FREE) return false
    return this.clear(page, retagged)
  }
  private judge(
    page: number,
    tag: number,
    consumed: number,
    published: number,
    fenced: boolean,
  ): number {
    const base = this.wrap(consumed - (consumed & ((1 << this.unitShift) - 1)))
    const offset = ((page - this.page(base)) & this.pageMask) << this.unitShift
    const age = (tag - this.lap(this.wrap(base + offset))) & this.lapMask
    // Age 0 is the current lap, small ages are later laps, and the upper half is behind.
    if (age > this.lapMask >>> 1) return FREE
    if (!fenced) return KEEP
    const window = consumed === published ? 0 : this.wrap(published - base)
    if (offset >= window) return FREE
    // A write that never published retagged this page for its next lap. Tag it back, so the
    // reader's release() frees it once the earlier lap's bytes are read.
    if (age === 1 && offset + 2 ** this.spanShift >= window) return RETAG
    return KEEP
  }
  /** Consumer: after committing past a page's end, clear the exact entry captured before commit. */
  releaseCaptured(page: number, expected: bigint): void {
    pipePause("release.page")
    this.clear(page, expected)
  }
  /** The ring's producer, on an empty ring: free the partly used page at its position.
   * Returns whether it freed one. */
  releaseIdle(position: number, sharedOnly: boolean): boolean {
    if (!(position & ((1 << this.unitShift) - 1))) return false
    const page = this.page(position),
      entry = atomicsLoad(this.entries, page)
    const words = splitWord(entry)
    const id = words[LOW]! & PAGE_ID_MASK,
      tag = words[HIGH]!
    if (!id || tag !== this.lap(position)) return false
    if (sharedOnly && id - 1 >= this.pool.shared) return false
    return this.clear(page, entry)
  }
  /** Whether the producer, whose ring holds unread units from `consumed`, could place one more unit
   * at `position` now. An exhausted pool first takes back pages earlier laps left behind, as a
   * write would. */
  canMap(position: number, consumed: number): boolean {
    if (this.hasRoom() || this.keeps(this.wrap(position), consumed)) return true
    return this.pool.scavenge() && this.hasRoom()
  }
  private hasRoom(): boolean {
    if (this.pool.available > 0) return true
    return !this.reservedBusy(0) || !this.reservedBusy(1)
  }
  /** Whether the page at `position` stays mapped until the producer writes there: it is tagged for
   * that lap, or holds the unread unit at `consumed`. A scavenge may free any other. */
  private keeps(position: number, consumed: number): boolean {
    const page = this.page(position)
    const words = splitWord(atomicsLoad(this.entries, page))
    const id = words[LOW]! & PAGE_ID_MASK,
      tag = words[HIGH]!
    if (!id) return false
    return (
      tag === this.lap(position) || (page === this.page(consumed) && tag === this.lap(consumed))
    )
  }
  private clear(page: number, entry: bigint): boolean {
    const words = splitWord(entry)
    const lowWord = words[LOW]!
    // Clear only the physical id; preserve (wrap, lap) so the next mapping advances wrap on wrap.
    const cleared = pack(lowWord & ~PAGE_ID_MASK, words[HIGH]!)
    if (atomicsCompareExchange(this.entries, page, entry, cleared) !== entry) return false
    const id = (lowWord & PAGE_ID_MASK) - 1
    if (id < this.pool.shared) this.pool.give(id)
    return true
  }
}

interface PipeSpace {
  buffer: SharedArrayBuffer
  capacity: number
  layout: PipeLayout
  bytePool: PagePool
  recordPool: PagePool
  payload: Uint8Array
  tickets: BigInt64Array
  ends: Uint32Array
}
export function pipeSpace(
  buffer: SharedArrayBuffer,
  capacity: number,
  maxWriters: number,
  maxReaders: number,
  scavenge: () => boolean,
): PipeSpace {
  const layout = pipeLayout(capacity, maxWriters, maxReaders)
  const { bytePool, recordPool, pageBytes, recordPage } = layout
  const recordSlots = recordPool.ids * recordPage
  return {
    buffer,
    capacity,
    layout,
    bytePool: new PagePool(buffer, bytePool, scavenge),
    recordPool: new PagePool(buffer, recordPool, scavenge),
    payload: new Uint8ArrayConstructor(buffer, bytePool.base, bytePool.ids * pageBytes),
    tickets: new BigInt64ArrayConstructor(
      buffer,
      recordPool.base,
      recordSlots * RecordStride.Tickets,
    ),
    ends: new Uint32ArrayConstructor(buffer, recordPool.base, recordSlots * RecordStride.Words),
  }
}
export function length(chunks: readonly Uint8Array[]): number {
  let total = 0
  for (let index = 0; index < chunks.length; index++) total += typedArrayLength(chunks[index]!)
  return total
}
/**
 * Where the last `copyInto` stopped. A read that crosses records fills the same buffers again
 * from there, so a vector of many small buffers is not walked from its start for every record.
 */
const scatter = {
  chunks: undefined as readonly Uint8Array[] | undefined,
  filled: 0,
  index: 0,
  skip: 0,
}
/** Copy `count` bytes of `copy` into `chunks`, after the first `filled` bytes they hold. */
function copyInto(
  chunks: readonly Uint8Array[],
  filled: number,
  copy: Uint8Array,
  count: number,
): void {
  const resumes = filled !== 0 && chunks === scatter.chunks && filled === scatter.filled
  let index = resumes ? scatter.index : 0,
    skip = resumes ? scatter.skip : filled
  for (let at = 0; at < count;) {
    const chunk = chunks[index]!
    const size = typedArrayLength(chunk)
    if (skip >= size) {
      skip -= size
      index++
      continue
    }
    const take = mathMin(size - skip, count - at)
    typedArrayCopy(chunk, skip, copy, at, at + take)
    at += take
    skip += take
  }
  scatter.chunks = chunks
  scatter.filled = filled + count
  scatter.index = index
  scatter.skip = skip
}
/** A read is done: let go of its buffers. */
export function endScatter(): void {
  scatter.chunks = undefined
}
function distance(written: bigint, read: bigint): number {
  return (low(written) - low(read)) >>> 0
}

/** Ring mapping word after its pipe retired: the ring's local cursors hold the frozen copy. */
const RETIRED = -1
/** Ring mapping word before any pipe cell is mapped for the cursor. */
const UNMAPPED = 0
/** Page-table entry and process-reservation words while nothing occupies them. */
const NO_ENTRY = 0n
const NO_RESERVATION = 0n
/** Index of the consumed cursor in the mapping words. */
const CONSUMED_CURSOR = 1
/** Sentinel returned by `drainHeldSingle` when the held consumption cell is stopped before progress. */
const RENEW_NEEDED = -0x7fff_ffff
export const SingleDrainStatus = objectFreeze({
  STOPPED: 0,
  DRAINED: 1,
  MULTI_WRITER: 2,
} as const)
export type SingleDrainStatus = (typeof SingleDrainStatus)[keyof typeof SingleDrainStatus]
export interface PipeRecord {
  ticket: bigint
  end: number
  index: number
  remaining: number
}

/** A reader slot uses its PID cell as a close marker. Only writer slots have page maps. */
export class PipeSlot {
  readonly refs: Int32Array
  readonly pid: Int32Array
  private readonly localPublished: BigInt64Array
  private readonly localConsumed: BigInt64Array
  protected readonly mapping: Int32Array
  /** Cached registry cell views, grown on demand so cursor operations allocate no per-cell views. */
  private cellWords?: Int32Array
  private cellCursors?: BigInt64Array
  private mappedCells = 0
  readonly epoch: BigInt64Array
  private readonly reservation: BigInt64Array
  constructor(
    buffer: SharedArrayBuffer,
    offset: number,
    protected readonly wake: () => void,
    protected readonly registry: PipePublicationRegistry,
    private readonly writer = false,
  ) {
    this.pid = new Int32ArrayConstructor(buffer, offset, 1)
    this.refs = new Int32ArrayConstructor(buffer, offset + 4, 1)
    this.localPublished = new BigInt64ArrayConstructor(buffer, offset + 8, 1)
    this.localConsumed = new BigInt64ArrayConstructor(buffer, offset + 16, 1)
    this.mapping = new Int32ArrayConstructor(buffer, offset + 24, 2)
    this.epoch = new BigInt64ArrayConstructor(buffer, offset + RING_EPOCH_AT, 1)
    this.reservation = new BigInt64ArrayConstructor(buffer, offset + 32, 1)
  }
  get incarnation(): number {
    return incarnationOf(low(atomicsLoad(this.epoch, 0)))
  }
  enter(incarnation: number, imageOwner = 0): SectionMode {
    for (;;) {
      const epoch = atomicsLoad(this.epoch, 0)
      const words = splitWord(epoch)
      const lo = words[LOW]!,
        hi = words[HIGH]!
      if (incarnationOf(lo) !== incarnation) return Section.NONE
      const owner = hi & EPOCH_OWNER_MASK
      const tracked = imageOwner > 0 && (!owner || owner === imageOwner)
      const next = addSection(lo, hi, tracked ? imageOwner : 0, false)
      if (atomicsCompareExchange(this.epoch, 0, epoch, next) === epoch)
        return tracked ? Section.OWNER : Section.OTHER
    }
  }
  enterCurrent(imageOwner = 0): { incarnation: number; mode: HeldSection } {
    for (;;) {
      const incarnation = this.incarnation
      const mode = this.enter(incarnation, imageOwner)
      if (mode !== Section.NONE) return { incarnation, mode }
    }
  }
  /** Publish a wake request against the exact lock we saw. A failed CAS must resample it. */
  protected contend(epoch: bigint, lo: number, hi: number): boolean {
    if (lo & EPOCH_CONTENDED) return true
    return atomicsCompareExchange(this.epoch, 0, epoch, pack(lo | EPOCH_CONTENDED, hi)) === epoch
  }
  enterWrite(incarnation: number, imageOwner = 0): WriteEnterResult {
    let spins = WRITE_SPINS
    for (;;) {
      const epoch = atomicsLoad(this.epoch, 0)
      const words = splitWord(epoch)
      const lo = words[LOW]!,
        hi = words[HIGH]!
      if (incarnationOf(lo) !== incarnation) return Section.NONE
      const owner = hi & EPOCH_OWNER_MASK
      // A tracked writer needs the image tag even if the other image is only reading.
      if (lo & EPOCH_WRITING || (imageOwner && owner && owner !== imageOwner)) {
        if (spins-- > 0 || !this.contend(epoch, lo, hi)) continue
        return Section.BUSY
      }
      const next = addSection(lo, hi, imageOwner, true)
      if (atomicsCompareExchange(this.epoch, 0, epoch, next) === epoch)
        return imageOwner ? Section.OWNER : Section.OTHER
    }
  }
  leave(mode: HeldSection): void {
    this.releaseSection(mode, false)
  }
  protected leaveWrite(mode: HeldSection): void {
    this.releaseSection(mode, true)
  }
  private releaseSection(mode: HeldSection, writing: boolean): void {
    for (;;) {
      const epoch = atomicsLoad(this.epoch, 0)
      const words = splitWord(epoch)
      let lo = words[LOW]!,
        hi = words[HIGH]!
      if (mode === Section.OTHER) lo--
      else {
        hi -= OWNER_SECTION
        if (writing) hi &= ~EPOCH_OWNER_WRITING
        if (!((hi >>> EPOCH_OWNER_COUNT_SHIFT) & EPOCH_OWNER_COUNT_MASK)) hi = 0
      }
      if (writing) lo &= ~EPOCH_WRITING
      const wake = lo & EPOCH_CONTENDED && (writing || (!hi && !(lo & EPOCH_WRITING)))
      if (wake) lo &= ~EPOCH_CONTENDED
      if (atomicsCompareExchange(this.epoch, 0, epoch, pack(lo, hi)) !== epoch) continue
      // A stopped writer's sweep may also have been waiting for the last other section.
      if (wake || (lo & EPOCH_NEEDS_SWEEP && !activeSections(lo, hi) && this.closed)) this.wake()
      return
    }
  }
  advance(incarnation: number): boolean {
    if (incarnation >= LAST_INCARNATION) return false
    const epoch = atomicsLoad(this.epoch, 0)
    const words = splitWord(epoch)
    const lo = words[LOW]!
    if (incarnationOf(lo) !== incarnation || activeSections(lo, words[HIGH]!)) return false
    const next = pack((incarnation + 1) << INCARNATION_SHIFT, 0)
    return atomicsCompareExchange(this.epoch, 0, epoch, next) === epoch
  }
  /** Only the broker can prove that this exact image will never resume its copy. */
  clearStoppedOwner(deadImageId: number, isWriter: boolean): boolean {
    if (!deadImageId) return false
    for (;;) {
      const epoch = atomicsLoad(this.epoch, 0)
      const words = splitWord(epoch)
      const hi = words[HIGH]!
      if ((hi & EPOCH_OWNER_MASK) !== deadImageId) return false
      let lo = words[LOW]!
      if (hi & EPOCH_OWNER_WRITING) lo &= ~EPOCH_WRITING
      if (!(lo & EPOCH_WRITING)) lo &= ~EPOCH_CONTENDED
      if (isWriter) lo |= EPOCH_NEEDS_SWEEP
      if (atomicsCompareExchange(this.epoch, 0, epoch, pack(lo, 0)) === epoch) return true
    }
  }
  beginReservation(owner: number, pid: number, sweeping = false): bigint | undefined {
    const reservation = pack(pid, owner || HOST_RESERVATION)
    const previous = atomicsCompareExchange(this.reservation, 0, NO_RESERVATION, reservation)
    if (previous === NO_RESERVATION) return reservation
    // Two reservations of one process at once must not take two slots. A sweep only ever retries
    // this slot.
    if (!sweeping && low(previous) === pid)
      throw new Error("pipe process reservation is in progress")
  }
  releaseReservation(reservation: bigint): void {
    atomicsCompareExchange(this.reservation, 0, reservation, NO_RESERVATION)
    if (low(atomicsLoad(this.epoch, 0)) & EPOCH_NEEDS_SWEEP) this.wake()
  }
  get abandoned(): boolean {
    return atomicsLoad(this.reservation, 0) === ABANDONED_RESERVATION
  }
  /** Called only after the exact reserving image's native stop has returned. */
  recoverReservation(owner: number): boolean {
    const reservation = atomicsLoad(this.reservation, 0)
    if (high(reservation) !== owner) return false
    if (this.owner >= 0) {
      this.releaseReservation(reservation)
      return false
    }
    if (
      atomicsCompareExchange(this.reservation, 0, reservation, ABANDONED_RESERVATION) !==
      reservation
    )
      return false
    // Keep any committed bytes and mappings. An interrupted reopen may still hold an old pin.
    atomicsStore(this.refs, 0, RingRefs.FROZEN)
    this.freezeOwner()
    atomicsStore(this.pid, 0, RECLAIMING)
    return true
  }
  /** Only the slot reservation changes a publication or close marker. Preserve
   * the writer's committed position and leave an existing consumption cell in place. */
  bind(pid: number): void {
    const old = atomicsLoad(this.mapping, 0)
    if (old === RETIRED) throw new Error("pipe endpoint is closed")
    const value = this.load(0) & ~(STOP | ALLOCATED)
    const ref = this.registry.allocate(pid)
    try {
      const index = ref & CELL_INDEX
      atomicsOr(this.registry.cellCursors(index), index * CURSOR_STRIDE + CURSOR_OFFSET, value)
      if (this.writer && atomicsLoad(this.mapping, CONSUMED_CURSOR) === UNMAPPED)
        this.bindConsumption()
      if (atomicsCompareExchange(this.mapping, 0, old, ref + 1) !== old)
        throw new Error("pipe endpoint is closed")
    } catch (error) {
      this.registry.leave(ref)
      throw error
    }
    this.drop(old)
  }
  private bindConsumption(): void {
    const ref = this.registry.allocateConsumption(false)
    const seen = atomicsCompareExchange(this.mapping, CONSUMED_CURSOR, UNMAPPED, ref + 1)
    if (seen === UNMAPPED) return
    this.registry.leave(ref)
    throw new Error("pipe endpoint is closed")
  }
  private syncCells(index: number): void {
    this.cellWords = this.registry.cellWords(index)
    this.cellCursors = this.registry.cellCursors(index)
    this.mappedCells = typedArrayLength(this.cellWords) / CellWord.Stride
  }
  /** Backing 64-bit view for a mapping word from `hold`: registry cursors or the local word. */
  protected cursorView(at: 0 | 1, mapped: number): BigInt64Array {
    if (mapped <= 0) return at ? this.localConsumed : this.localPublished
    const index = (mapped - 1) & CELL_INDEX
    if (index >= this.mappedCells) this.syncCells(index)
    return this.cellCursors!
  }
  /** Element index inside `cursorView(at, mapped)`. */
  protected cursorSlot(mapped: number): number {
    return mapped <= 0 ? 0 : ((mapped - 1) & CELL_INDEX) * CURSOR_STRIDE + CURSOR_OFFSET
  }
  /** Load a cursor (0 published, 1 consumed). A registry cell may be released and reused
   * at any time nobody holds it, so its load is validated against the cell's tag after. */
  load(at: 0 | 1): bigint {
    for (;;) {
      const mapped = atomicsLoad(this.mapping, at)
      if (mapped <= 0) return atomicsLoad(at ? this.localConsumed : this.localPublished, 0)
      const ref = mapped - 1
      const index = ref & CELL_INDEX
      if (index >= this.mappedCells) this.syncCells(index)
      const value = atomicsLoad(this.cellCursors!, index * CURSOR_STRIDE + CURSOR_OFFSET)
      // The cell's epoch word still carries the reference's tag (registry.current, inlined).
      if (
        atomicsLoad(this.cellWords!, index * CellWord.Stride + CellWord.Epoch) >>>
          CELL_TAG_SHIFT ===
        ref >>> CELL_TAG_SHIFT
      )
        return value
      // The mapping moves on before its hold drops, so a released cell means a new mapping,
      // unless a corrupted mapping names a released cell: then report a stopped cursor.
      if (atomicsLoad(this.mapping, at) === mapped) return value | STOP
    }
  }
  /** Hold the mapped cell across a mutation. Returns the mapping word for cursor/drop. */
  protected hold(at: 0 | 1): number {
    for (;;) {
      const mapped = atomicsLoad(this.mapping, at)
      if (mapped <= 0 || this.registry.enter(mapped - 1)) return mapped
      if (atomicsLoad(this.mapping, at) === mapped) return RETIRED
    }
  }
  protected drop(mapped: number): void {
    if (mapped > 0) this.registry.leave(mapped - 1)
  }
  retire(): void {
    this.retireCursor(0)
    if (this.writer) this.retireCursor(CONSUMED_CURSOR)
  }
  get retired(): boolean {
    return atomicsLoad(this.mapping, this.writer ? CONSUMED_CURSOR : 0) === RETIRED
  }
  /** A concurrent renewal may have replaced the held cell. Freeze the replacement
   * too before unlinking. Only the winning CAS releases the mapping hold. */
  private retireCursor(at: 0 | 1): void {
    for (;;) {
      const mapped = this.hold(at)
      if (mapped === RETIRED) return
      const value = atomicsOr(this.cursorView(at, mapped), this.cursorSlot(mapped), STOP)
      this.drop(mapped)
      atomicsStore(at ? this.localConsumed : this.localPublished, 0, value | STOP)
      if (atomicsCompareExchange(this.mapping, at, mapped, RETIRED) !== mapped) continue
      this.drop(mapped)
      return
    }
  }
  get owner(): number {
    return atomicsLoad(this.pid, 0)
  }
  get references(): number {
    return atomicsLoad(this.refs, 0)
  }
  get closed(): boolean {
    return stopped(this.load(0))
  }
  protected freeze(at: 0 | 1): void {
    const mapped = this.hold(at)
    atomicsOr(this.cursorView(at, mapped), this.cursorSlot(mapped), STOP)
    this.drop(mapped)
  }
  freezeOwner(): void {
    this.freeze(0)
  }
}

export class Ring extends PipeSlot {
  readonly capacity: number
  private readonly recordCapacity: number
  /** The most bytes one write puts in whole or not at all. */
  private readonly atomicBytes: number
  private readonly bytes: PageMap
  private readonly records: PageMap
  private readonly headRecord: PipeRecord = { ticket: 0n, end: 0, index: 0, remaining: 0 }
  private stoppedConsumed = 0n
  private lastComplete = false
  private lastNextConsumed = 0n
  private expectedRemaining = 0
  private reservedRecordPageId = -1
  /** True when the last `head()` returned `undefined` because the ring was stopped and empty. */
  headStoppedEmpty = false
  singleStatus: SingleDrainStatus = SingleDrainStatus.STOPPED
  constructor(
    private readonly space: PipeSpace,
    offset: number,
    writerSlot: number,
    wake: () => void,
    registry: PipePublicationRegistry,
  ) {
    super(space.buffer, offset, wake, registry, true)
    const { buffer, layout } = space
    this.capacity = space.capacity
    this.recordCapacity = records(space.capacity)
    this.atomicBytes = mathMin(PIPE_BUF, space.capacity)
    let at = offset + RING_HEADER
    const table = (count: number): BigInt64Array => {
      const entries = new BigInt64ArrayConstructor(buffer, at, count)
      at += count * PAGE_ENTRY_BYTES
      return entries
    }
    const hints = (): Int32Array => {
      const view = new Int32ArrayConstructor(buffer, at, RESERVED_PAGES)
      at += HINT_BYTES
      return view
    }
    const byteTable = table(layout.pages),
      recordTable = table(layout.recordPages)
    const byteHints = hints(),
      recordHints = hints()
    const reserved = (pool: PoolLayout) => pool.shared + writerSlot * RESERVED_PAGES
    this.bytes = new PageMap(
      byteTable,
      byteHints,
      space.bytePool,
      reserved(layout.bytePool),
      log2(layout.pageBytes),
      log2(this.capacity),
      32,
    )
    this.records = new PageMap(
      recordTable,
      recordHints,
      space.recordPool,
      reserved(layout.recordPool),
      log2(layout.recordPage),
      log2(this.recordCapacity),
      29,
    )
  }
  freezeConsumption(): void {
    this.freeze(CONSUMED_CURSOR)
  }
  /** Whether a write of `atomicBytes` would go in now, if nobody else writes first. */
  get writable(): boolean {
    for (;;) {
      const epoch = atomicsLoad(this.epoch, 0)
      const lo = low(epoch)
      if (!(lo & EPOCH_WRITING)) break
      if (this.contend(epoch, lo, high(epoch))) return false
    }
    const consumed = this.load(1),
      published = this.load(0)
    const record = recordCounter(published),
      consumedRecord = recordCounter(consumed)
    // A writer's reserved pages hold any write to an empty ring.
    if (record === consumedRecord) return true
    return (
      this.capacity - distance(published, consumed) >= this.atomicBytes &&
      ((record - consumedRecord) & RECORD_MASK) < this.recordCapacity &&
      this.records.canMap(record, consumedRecord) &&
      // A partly used page at the writer's position holds unread bytes, so it is mapped: at most
      // the page such a write ends in is missing.
      this.bytes.canMap(low(published) + this.atomicBytes - 1, low(consumed))
    )
  }
  /** Null proves the ring was empty with its writer open. An unavailable
   * record or stopped publication needs a fresh pipe-wide observation. */
  head(): PipeRecord | null | undefined {
    this.headStoppedEmpty = false
    for (;;) {
      const consumed = this.load(1)
      const words = splitWord(consumed)
      const position = words[LOW]!,
        index = (words[HIGH]! >>> 2) & RECORD_MASK
      const published = this.load(0)
      if (index === recordCounter(published)) {
        if (position !== low(published)) return undefined
        if (!stopped(published)) return null
        this.headStoppedEmpty = true
        return undefined
      }
      const slot = this.recordSlot(index)
      if (slot >= 0) return this.recordAt(slot, index, position)
      // No slot means another reader consumed the record meanwhile: look at the one after it.
      if (this.load(1) === consumed) return undefined
    }
  }
  private recordAt(slot: number, index: number, position: number): PipeRecord {
    const end = this.space.ends[slot * RecordStride.Words + RecordWord.End]!
    this.headRecord.index = index
    this.headRecord.end = end
    this.headRecord.remaining = (end - position) >>> 0
    this.headRecord.ticket = atomicsLoad(this.space.tickets, slot * RecordStride.Tickets)
    return this.headRecord
  }
  private recordSlot(record: number): number {
    const id = this.records.find(record)
    if (id < 0) return -1
    const perPage = this.space.layout.recordPage
    return id * perPage + (record & (perPage - 1))
  }
  private recordSlotExpected(record: number): number {
    const id = this.records.findExpected(record)
    if (id < 0) return -1
    const perPage = this.space.layout.recordPage
    return id * perPage + (record & (perPage - 1))
  }
  write(
    chunks: readonly Uint8Array[],
    writer: { readonly live: boolean },
    sequence: BigInt64Array,
    incarnation: number,
    imageOwner = 0,
    wholes: WholeWrite = WholeWrite.ATOMIC,
  ): number {
    const mode = this.enterWrite(incarnation, imageOwner)
    if (mode === Section.NONE) return -PipeErrno.BADF
    if (mode === Section.BUSY) return -PipeErrno.AGAIN
    // Hold the published cell from its load to the publishing CAS. A refused hold (the cell
    // is at its hold limit) still leaves the section.
    let mapped = 0
    try {
      mapped = this.hold(0)
      const ticket = atomicsAdd(sequence, 0, 1n) + 1n
      return this.writeEntered(
        chunks,
        writer,
        ticket,
        wholes,
        this.cursorView(0, mapped),
        this.cursorSlot(mapped),
      )
    } finally {
      this.drop(mapped)
      this.leaveWrite(mode)
    }
  }
  /** Whether a write of `count` bytes goes in whole, by `PIPE_BUF`. */
  atomic(count: number): boolean {
    return count <= this.atomicBytes
  }
  private writeEntered(
    chunks: readonly Uint8Array[],
    writer: { readonly live: boolean },
    ticket: bigint,
    wholes: WholeWrite,
    publication: BigInt64Array,
    pubSlot: number,
  ): number {
    const published = atomicsLoad(publication, pubSlot)
    const publishedWords = splitWord(published)
    const position = publishedWords[LOW]!,
      flags = publishedWords[HIGH]!
    if (flags & 1) return -PipeErrno.BADF
    const record = (flags >>> 2) & RECORD_MASK
    const consumedWords = splitWord(this.load(1))
    const free = this.capacity - ((position - consumedWords[LOW]!) >>> 0)
    const usedRecords = (record - (consumedWords[HIGH]! >>> 2)) & RECORD_MASK
    const requested = length(chunks)
    const whole =
      wholes === WholeWrite.ALL || (wholes === WholeWrite.ATOMIC && this.atomic(requested))
    if (usedRecords >= this.recordCapacity || (whole && free < requested)) return -PipeErrno.AGAIN
    pipePause("write.loaded")
    let idle = false
    if (!usedRecords && free === this.capacity) {
      idle = this.bytes.releaseIdle(position, true)
      idle = this.records.releaseIdle(record, true) || idle
    }
    const count = this.reserve(position, record, mathMin(requested, free), whole ? requested : 1)
    if (!count) {
      if (idle) this.wake()
      return -PipeErrno.AGAIN
    }
    pipePause("write.reserved")
    this.copyIn(chunks, position, count)
    const perPage = this.space.layout.recordPage
    const slot = this.reservedRecordPageId * perPage + (record & (perPage - 1))
    atomicsStore(this.space.tickets, slot * RecordStride.Tickets, ticket)
    this.space.ends[slot * RecordStride.Words + RecordWord.End] = (position + count) >>> 0
    pipePause("write.copied")
    // Payload AND record metadata become visible in one canonical CAS. Revocation captures
    // precisely this committed prefix; unused tickets never block readers behind a zombie.
    const next = pack((position + count) >>> 0, (flags & 3) | (((record + 1) & RECORD_MASK) << 2))
    if (writer.live && atomicsCompareExchange(publication, pubSlot, published, next) === published)
      return count
    pipePause("write.failed")
    // Nothing was published, so the pages just mapped lie outside the unread window.
    if (this.sweep(true) || idle) this.wake()
    return -PipeErrno.BADF
  }
  /** Map the record slot and at least `minimum` payload bytes. Returns the bytes mapped. */
  private reserve(position: number, record: number, count: number, minimum: number): number {
    if (!count) return 0
    const recordId = this.records.ensureOne(record)
    if (recordId >= 0) {
      this.reservedRecordPageId = recordId
      pipePause("write.record")
      const mapped = this.bytes.ensure(position, count)
      if (mapped >= minimum) return mapped
    }
    if (this.sweep(true)) this.wake()
    return 0
  }
  /** Return every page outside this ring's unread window. `fenced` asserts that no producer
   * can write the ring now: its own producer calling or a slot reclaim that advanced the incarnation. Returns whether it freed;
   * the caller wakes waiters. */
  sweep(fenced: boolean): boolean {
    // Published first: a consumer cursor read after it never passes it.
    const published = this.load(0)
    const end = low(published),
      last = recordCounter(published)
    pipePause("sweep.cursors")
    const bytes = this.bytes.sweep(() => low(this.load(1)), end, fenced)
    const records = this.records.sweep(() => recordCounter(this.load(1)), last, fenced)
    return bytes || records
  }
  private copyIn(chunks: readonly Uint8Array[], position: number, count: number): void {
    const unit = this.space.layout.pageBytes
    let copied = 0
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]!
      const take = mathMin(typedArrayLength(chunk), count - copied)
      for (let at = 0; at < take;) {
        const target = (position + copied + at) >>> 0,
          offset = target & (unit - 1)
        const piece = mathMin(take - at, unit - offset)
        const base = this.bytes.find(target) * unit + offset
        typedArrayCopy(this.space.payload, base, chunk, at, at + piece)
        at += piece
      }
      copied += take
      if (copied === count) break
    }
  }
  /** Copy committed bytes into private scratch and record every completed page's pre-commit
   * entry for post-commit release. Returns the number of pages to release, or -1 on a stale view. */
  private copyOut(copy: Uint8Array, position: number, count: number): number {
    const unit = this.space.layout.pageBytes
    let releases = 0
    for (let at = 0; at < count;) {
      const source = (position + at) >>> 0,
        offset = source & (unit - 1)
      const id = this.bytes.findExpected(source)
      if (id < 0) return -1
      const piece = mathMin(count - at, unit - offset),
        base = id * unit + offset
      typedArrayCopy(copy, at, this.space.payload, base, base + piece)
      if (offset + piece === unit)
        releases = recordRelease(releases, this.bytes.foundPage, this.bytes.foundEntry)
      at += piece
    }
    return releases
  }
  /**
   * Take bytes from the head record, or from `expected` only. `filled` bytes of `chunks` already
   * hold what came just before `expected`, so then no other consumer may have taken any of it.
   */
  read(
    chunks: readonly Uint8Array[],
    reader: { readonly live: boolean },
    expected: PipeRecord,
    filled: number,
    wanted: number,
  ): number {
    this.expectedRemaining = expected.remaining
    for (;;) {
      const mapped = this.hold(CONSUMED_CURSOR)
      let consumed: bigint
      try {
        const cursors = this.cursorView(CONSUMED_CURSOR, mapped)
        const cursorAt = this.cursorSlot(mapped)
        consumed = atomicsLoad(cursors, cursorAt)
        // Recheck after every load, including a successor a killer's scan missed.
        if (!reader.live || mapped <= UNMAPPED) return -PipeErrno.BADF
        if (!stopped(consumed))
          return this.commitHeldRecord(
            chunks,
            wanted,
            cursors,
            cursorAt,
            consumed,
            expected.index,
            filled,
          )
      } finally {
        this.drop(mapped)
      }
      if (!this.renew(mapped, consumed, reader))
        return reader.live ? -PipeErrno.NFILE : -PipeErrno.BADF
    }
  }
  /**
   * Drain consecutive records while this ring is the pipe's sole writer. Holds the consumption
   * cursor once across consecutive records, re-checking reader liveness after every cursor load
   * and exiting immediately if a second writer is admitted or another reader interleaves.
   */
  readSingleWriter(
    chunks: readonly Uint8Array[],
    reader: { readonly live: boolean },
    expected: PipeRecord,
    wanted: number,
    writerMask: Int32Array,
    soleMask: number,
  ): number {
    this.singleStatus = SingleDrainStatus.STOPPED
    for (;;) {
      const mapped = this.hold(CONSUMED_CURSOR)
      let outcome: number
      try {
        outcome = this.drainHeldSingle(
          chunks,
          reader,
          mapped,
          expected.index,
          wanted,
          writerMask,
          soleMask,
        )
      } finally {
        this.drop(mapped)
      }
      if (outcome !== RENEW_NEEDED) return outcome
      if (!this.renew(mapped, this.stoppedConsumed, reader))
        return reader.live ? -PipeErrno.NFILE : -PipeErrno.BADF
    }
  }
  private drainHeldSingle(
    chunks: readonly Uint8Array[],
    reader: { readonly live: boolean },
    mapped: number,
    firstRecord: number,
    wanted: number,
    writerMask: Int32Array,
    soleMask: number,
  ): number {
    const cursors = this.cursorView(CONSUMED_CURSOR, mapped)
    const cursorAt = this.cursorSlot(mapped)
    let taken = 0
    let expectedRecord = firstRecord
    let expectedConsumed: bigint | undefined
    for (;;) {
      const consumed = atomicsLoad(cursors, cursorAt)
      if (!reader.live || mapped <= UNMAPPED) return taken || -PipeErrno.BADF
      if (stopped(consumed)) {
        if (taken > 0) return taken
        this.stoppedConsumed = consumed
        return RENEW_NEEDED
      }
      if (expectedConsumed !== undefined && consumed !== expectedConsumed) return taken
      const step = this.commitHeldRecord(
        chunks,
        wanted,
        cursors,
        cursorAt,
        consumed,
        expectedRecord,
        taken,
        writerMask,
        soleMask,
      )
      if (step <= 0) return taken || step
      taken += step
      if (taken === wanted || !this.lastComplete || this.singleStatus === SingleDrainStatus.DRAINED)
        return taken
      expectedRecord = (expectedRecord + 1) & RECORD_MASK
      expectedConsumed = this.lastNextConsumed
    }
  }
  /** Renew exactly the frozen snapshot. A scan may stop the candidate even
   * before the swap, so merge the position with OR and always load again. */
  private renew(mapped: number, consumed: bigint, reader: { readonly live: boolean }): boolean {
    let ref: number
    try {
      ref = this.registry.allocateConsumption(true)
    } catch (error) {
      if (!isInstance(error, ProcessError) || error.errno !== PipeErrno.NFILE) throw error
      return reader.live && atomicsLoad(this.mapping, CONSUMED_CURSOR) !== mapped
    }
    pipePause("renew.allocated")
    const index = ref & CELL_INDEX
    atomicsOr(
      this.registry.cellCursors(index),
      index * CURSOR_STRIDE + CURSOR_OFFSET,
      consumed & ~STOP,
    )
    const previous = atomicsCompareExchange(this.mapping, CONSUMED_CURSOR, mapped, ref + 1)
    if (previous === mapped) {
      pipePause("renew.swapped")
      this.drop(mapped)
    } else this.registry.leave(ref)
    return true
  }
  private commitHeldRecord(
    chunks: readonly Uint8Array[],
    wanted: number,
    consumption: BigInt64Array,
    cursorAt: number,
    consumed: bigint,
    expectedRecord: number,
    filled: number,
    writerMask?: Int32Array,
    soleMask?: number,
  ): number {
    const consumedWords = splitWord(consumed)
    const position = consumedWords[LOW]!,
      flags = consumedWords[HIGH]!
    const record = (flags >>> 2) & RECORD_MASK
    if (record !== expectedRecord) return -PipeErrno.AGAIN
    const publishedWords = splitWord(this.load(0))
    const written = publishedWords[LOW]!,
      writtenFlags = publishedWords[HIGH]!
    const writtenRecord = (writtenFlags >>> 2) & RECORD_MASK
    if (record === writtenRecord) {
      if (writerMask !== undefined && atomicsLoad(writerMask, 0) === soleMask)
        this.singleStatus = SingleDrainStatus.DRAINED
      return writtenFlags & 1 ? 0 : -PipeErrno.AGAIN
    }
    if (filled > 0 && writerMask !== undefined && atomicsLoad(writerMask, 0) !== soleMask) {
      this.singleStatus = SingleDrainStatus.MULTI_WRITER
      return -PipeErrno.AGAIN
    }
    const slot = this.recordSlotExpected(record)
    if (slot < 0) return -PipeErrno.AGAIN
    const recordPage = this.records.foundPage
    const recordEntry = this.records.foundEntry
    const remaining =
      (this.space.ends[slot * RecordStride.Words + RecordWord.End]! - position) >>> 0
    if (filled && writerMask === undefined && remaining !== this.expectedRemaining)
      return -PipeErrno.AGAIN
    // A stale view can read a reused record; clamp so it never copies past committed bytes.
    const count = mathMin(wanted - filled, remaining, (written - position) >>> 0)
    if (!count) return -PipeErrno.AGAIN
    pipePause("read.loaded")
    // Copy before the CAS: a consumer that loses the race must leave the caller's buffer alone.
    const copy = scratchFor(count)
    const releases = this.copyOut(copy, position, count)
    if (releases < 0) return -PipeErrno.AGAIN
    pipePause("read.copied")
    const complete = count === remaining
    const nextRecord = (record + (complete ? 1 : 0)) & RECORD_MASK
    const next = pack((position + count) >>> 0, (flags & 3) | (nextRecord << 2))
    if (atomicsCompareExchange(consumption, cursorAt, consumed, next) !== consumed)
      return -PipeErrno.AGAIN
    pipePause("read.committed")
    for (let i = 0; i < releases; i++)
      this.bytes.releaseCaptured(releasePages[i]!, releaseEntries[i]!)
    const recordUnitMask = this.space.layout.recordPage - 1
    if (complete && (record & recordUnitMask) === recordUnitMask)
      this.records.releaseCaptured(recordPage, recordEntry)
    copyInto(chunks, filled, copy, count)
    this.lastComplete = complete
    this.lastNextConsumed = next
    if (
      complete &&
      nextRecord === writtenRecord &&
      writerMask !== undefined &&
      atomicsLoad(writerMask, 0) === soleMask
    )
      this.singleStatus = SingleDrainStatus.DRAINED
    return count
  }
}
