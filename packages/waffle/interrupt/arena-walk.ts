import { ContinuationAbi as abi } from "./continuation-abi.js"
import { ClosureKind, layoutForSite, type RewindMap } from "./rewind-map.js"

/** Upper bound on captured frames walked from a single arena snapshot. */
export const MAX_WALK_FRAMES = 65_536
/** Upper bound on arena chunks walked from a single arena snapshot. */
export const MAX_WALK_CHUNKS = 4_096
const WORD_ALIGN = 4
const UINT32_MAX = 0xffff_ffff
const WASM32_ADDRESS_SPACE_BYTES = UINT32_MAX + 1

/** One frame record observed during an arena walk, in unwind (innermost-first) order. */
interface FrameRecord {
  readonly ordinal: number
  readonly siteId: number
}

/** Verified result of walking one captured arena snapshot. */
export interface ArenaWalk {
  readonly generation: number
  readonly frames: readonly FrameRecord[]
  /** Sorted, deduplicated lazy closure ordinals present on the captured stack. */
  readonly lazyOrdinals: readonly number[]
  readonly chunksVisited: number
}

/** Rejected captured arena snapshot. */
export class ArenaWalkError extends Error {
  override readonly name = "ArenaWalkError"
  constructor(reason: string) {
    super(`invalid arena snapshot: ${reason}`)
  }
}

function fail(reason: string): never {
  throw new ArenaWalkError(reason)
}

function checkedEnd(base: number, len: number, memoryLen: number, label: string): number {
  const end = base + len
  if (!Number.isSafeInteger(end) || end > UINT32_MAX) fail(`${label} wraps 32-bit address space`)
  if (end > memoryLen) fail(`${label} exceeds linear memory bounds`)
  return end
}

interface ArenaMemory {
  readonly byteLength: number
  readU32(offset: number): number
}

/** Sparse page-indexed linear memory snapshot suitable for zero-copy arena walking. */
export interface SparseArenaSnapshot {
  readonly totalBytes: number
  readonly pageBytes: number
  readonly indices: Uint32Array
  readonly data: ArrayBuffer
}

function denseMemory(memory: ArrayBuffer | SharedArrayBuffer | Uint8Array): ArenaMemory {
  const bytes = memory instanceof Uint8Array ? memory : new Uint8Array(memory)
  const byteLength = bytes.byteLength
  const view = new DataView(bytes.buffer, bytes.byteOffset, byteLength)
  return {
    byteLength,
    readU32(offset: number): number {
      if (offset < 0 || offset + WORD_ALIGN > byteLength) fail("read out of linear memory bounds")
      return view.getUint32(offset, true)
    },
  }
}

function findSparsePage(indices: Uint32Array, page: number): number {
  let low = 0
  let high = indices.length - 1
  while (low <= high) {
    const mid = (low + high) >>> 1
    const current = indices[mid]!
    if (current === page) return mid
    if (current < page) low = mid + 1
    else high = mid - 1
  }
  return -1
}

function readSparseByte(
  dataBytes: Uint8Array,
  indices: Uint32Array,
  pageBytes: number,
  offset: number,
): number {
  const page = Math.floor(offset / pageBytes)
  const slot = findSparsePage(indices, page)
  if (slot < 0) return 0
  return dataBytes[slot * pageBytes + (offset - page * pageBytes)]!
}

function validateSparseSnapshot(snapshot: SparseArenaSnapshot): void {
  const { totalBytes, pageBytes, indices, data } = snapshot
  if (
    !Number.isSafeInteger(totalBytes) ||
    totalBytes < 0 ||
    totalBytes > WASM32_ADDRESS_SPACE_BYTES
  ) {
    fail("invalid sparse snapshot totalBytes")
  }
  if (!Number.isSafeInteger(pageBytes) || pageBytes < WORD_ALIGN || pageBytes % WORD_ALIGN !== 0) {
    fail("invalid sparse snapshot pageBytes")
  }
  if (totalBytes % pageBytes !== 0) fail("sparse snapshot totalBytes is not page-aligned")
  const count = indices.length
  if (data.byteLength !== count * pageBytes) fail("sparse snapshot data length mismatch")
  const maxPages = totalBytes / pageBytes
  let previous = -1
  for (let i = 0; i < count; i++) {
    const index = indices[i]!
    if (index <= previous || index >= maxPages) fail("sparse snapshot page indices invalid")
    previous = index
  }
}

function sparseMemory(snapshot: SparseArenaSnapshot): ArenaMemory {
  validateSparseSnapshot(snapshot)
  const { totalBytes, pageBytes, indices, data } = snapshot
  const dataView = new DataView(data)
  const dataBytes = new Uint8Array(data)
  return {
    byteLength: totalBytes,
    readU32(offset: number): number {
      if (offset < 0 || offset + WORD_ALIGN > totalBytes) fail("read out of linear memory bounds")
      const page = Math.floor(offset / pageBytes)
      const inPage = offset - page * pageBytes
      if (inPage + WORD_ALIGN <= pageBytes) {
        const slot = findSparsePage(indices, page)
        if (slot < 0) return 0
        return dataView.getUint32(slot * pageBytes + inPage, true)
      }
      const b0 = readSparseByte(dataBytes, indices, pageBytes, offset)
      const b1 = readSparseByte(dataBytes, indices, pageBytes, offset + 1)
      const b2 = readSparseByte(dataBytes, indices, pageBytes, offset + 2)
      const b3 = readSparseByte(dataBytes, indices, pageBytes, offset + 3)
      return (b0 | (b1 << 8) | (b2 << 16) | (b3 << 24)) >>> 0
    },
  }
}

interface ChunkHeader {
  readonly previousBase: number
  readonly previousTop: number
  readonly capacity: number
  readonly limit: number
}

function validateChunk(memory: ArenaMemory, base: number, isFirst: boolean): ChunkHeader {
  const { chunk, static_arena: region } = abi
  if (!isFirst && base % region.align !== 0) fail("grown chunk base is not aligned")
  if (base % WORD_ALIGN !== 0) fail("chunk base is not 4-byte aligned")
  checkedEnd(base, chunk.bytes, memory.byteLength, "chunk header")
  const previousBase = memory.readU32(base + chunk.previous_base)
  const previousTop = memory.readU32(base + chunk.previous_top)
  const capacity = memory.readU32(base + chunk.capacity)
  if (capacity < chunk.bytes) fail("chunk capacity smaller than header")
  const limit = checkedEnd(base, capacity, memory.byteLength, "chunk interval")
  return { previousBase, previousTop, capacity, limit }
}

function validateTopInChunk(top: number, base: number, limit: number): void {
  const minTop = base + abi.chunk.bytes
  if (top < minTop || top > limit) fail("chunk top lies outside chunk bounds")
}

function stepPreviousChunk(
  memory: ArenaMemory,
  curChunk: number,
  firstBase: number,
  firstCapacity: number,
  visited: Set<number>,
): readonly [number, number] {
  if (visited.size >= MAX_WALK_CHUNKS) fail("chunk chain exceeds MAX_WALK_CHUNKS")
  const prevBase = memory.readU32(curChunk + abi.chunk.previous_base)
  const prevTop = memory.readU32(curChunk + abi.chunk.previous_top)
  if (prevBase === 0) fail("non-first chunk has null previous_base")
  if (visited.has(prevBase)) fail("cycle detected in arena chunk chain")
  visited.add(prevBase)
  const isFirst = prevBase === firstBase
  const prevHeader = validateChunk(memory, prevBase, isFirst)
  if (isFirst && prevHeader.capacity !== firstCapacity)
    fail("previous first chunk capacity disagrees with header")
  // Accept `prevTop === prevHeader.limit` when a record filled the previous chunk exactly.
  validateTopInChunk(prevTop, prevBase, prevHeader.limit)
  if (!isFirst && prevTop === prevBase + abi.chunk.bytes) fail("empty intermediate arena chunk")
  return [prevBase, prevTop]
}

function readArenaHeader(memory: ArenaMemory, arenaBase: number) {
  const { header } = abi
  if (arenaBase < 0 || arenaBase % WORD_ALIGN !== 0) fail("arena base is not 4-byte aligned")
  const headerEnd = checkedEnd(arenaBase, header.bytes, memory.byteLength, "arena header")
  const magic = memory.readU32(arenaBase + header.magic)
  if (magic !== abi.arena_magic) fail(`unexpected arena magic 0x${magic.toString(16)}`)
  const revision = memory.readU32(arenaBase + header.abi_revision)
  if (revision !== abi.abi_revision) fail(`unexpected arena ABI revision ${revision}`)
  const generation = memory.readU32(arenaBase + header.generation)
  if (generation === 0) fail("arena generation is zero")
  const firstBase = memory.readU32(arenaBase + header.first_chunk_base)
  const firstCapacity = memory.readU32(arenaBase + header.first_chunk_capacity)
  const top = memory.readU32(arenaBase + header.top)
  const curChunk = memory.readU32(arenaBase + header.top_chunk_base)
  if (firstBase !== headerEnd) fail("first_chunk_base does not immediately follow arena header")
  return { generation, firstBase, firstCapacity, top, curChunk }
}

interface WalkCursor {
  curChunk: number
  top: number
  readonly firstBase: number
  readonly firstCapacity: number
  readonly visited: Set<number>
}

function advanceIfChunkEmpty(memory: ArenaMemory, cursor: WalkCursor): boolean {
  if (cursor.top !== cursor.curChunk + abi.chunk.bytes) return false
  if (cursor.curChunk === cursor.firstBase) return true
  const [prevBase, prevTop] = stepPreviousChunk(
    memory,
    cursor.curChunk,
    cursor.firstBase,
    cursor.firstCapacity,
    cursor.visited,
  )
  cursor.curChunk = prevBase
  cursor.top = prevTop
  return false
}

function consumeGlobalsRecord(memory: ArenaMemory, cursor: WalkCursor, map: RewindMap): void {
  const { chunk, record } = abi
  const globalsRecord = map.globalsPayloadBytes + record.trailer_bytes
  if (globalsRecord > UINT32_MAX) fail("globals record size overflow")
  if (cursor.top - (cursor.curChunk + chunk.bytes) < globalsRecord)
    fail("top chunk does not contain globals image record")
  const globalsTrailer = cursor.top - record.trailer_bytes
  const payloadField = memory.readU32(globalsTrailer)
  const marker = memory.readU32(globalsTrailer + WORD_ALIGN)
  if (marker !== record.globals_image_marker || payloadField !== map.globalsPayloadBytes)
    fail("invalid globals image trailer")
  cursor.top -= globalsRecord
  advanceIfChunkEmpty(memory, cursor)
}

function consumeFrameRecord(
  memory: ArenaMemory,
  cursor: WalkCursor,
  map: RewindMap,
): { readonly frame: FrameRecord; readonly isLazy: boolean } {
  const dataStart = cursor.curChunk + abi.chunk.bytes
  if (cursor.top < dataStart + abi.record.trailer_bytes) fail("truncated frame trailer in chunk")
  const trailer = cursor.top - abi.record.trailer_bytes
  const siteId = memory.readU32(trailer)
  const ordinal = memory.readU32(trailer + WORD_ALIGN)
  const closure = map.closures[ordinal]
  if (!closure) fail(`frame ordinal ${ordinal} out of range`)
  const layoutId = layoutForSite(closure, siteId)
  if (layoutId === undefined) fail(`frame site ${siteId} out of range for ordinal ${ordinal}`)
  const layout = map.layouts[layoutId]
  if (!layout) fail("layout_id out of range")
  if (cursor.top - dataStart < layout.recordBytes)
    fail("frame record underflows current arena chunk")
  cursor.top -= layout.recordBytes
  return {
    frame: Object.freeze({ ordinal, siteId }),
    isLazy: closure.kind.kind === ClosureKind.Lazy,
  }
}

function walkArenaMemory(memory: ArenaMemory, arenaBase: number, map: RewindMap): ArenaWalk {
  const hdr = readArenaHeader(memory, arenaBase)
  const firstChunk = validateChunk(memory, hdr.firstBase, true)
  if (firstChunk.capacity !== hdr.firstCapacity)
    fail("first chunk capacity disagrees with arena header")
  if (firstChunk.previousBase !== 0 || firstChunk.previousTop !== 0)
    fail("first chunk has non-zero previous link")

  const topInfo = validateChunk(memory, hdr.curChunk, hdr.curChunk === hdr.firstBase)
  if (hdr.curChunk === hdr.firstBase && topInfo.capacity !== hdr.firstCapacity)
    fail("top chunk capacity disagrees with first chunk")
  validateTopInChunk(hdr.top, hdr.curChunk, topInfo.limit)

  const cursor: WalkCursor = {
    curChunk: hdr.curChunk,
    top: hdr.top,
    firstBase: hdr.firstBase,
    firstCapacity: hdr.firstCapacity,
    visited: new Set<number>([hdr.curChunk]),
  }
  consumeGlobalsRecord(memory, cursor, map)

  const frames: FrameRecord[] = []
  const lazySet = new Set<number>()
  while (!(cursor.curChunk === hdr.firstBase && cursor.top === hdr.firstBase + abi.chunk.bytes)) {
    if (frames.length >= MAX_WALK_FRAMES) fail("captured stack exceeds MAX_WALK_FRAMES")
    const { frame, isLazy } = consumeFrameRecord(memory, cursor, map)
    frames.push(frame)
    if (isLazy) lazySet.add(frame.ordinal)
    if (advanceIfChunkEmpty(memory, cursor)) break
  }
  if (cursor.curChunk !== hdr.firstBase || cursor.top !== hdr.firstBase + abi.chunk.bytes)
    fail("non-empty remainder after arena walk")
  const lazyOrdinals = Array.from(lazySet).toSorted((a, b) => a - b)
  return Object.freeze({
    generation: hdr.generation,
    frames: Object.freeze(frames),
    lazyOrdinals: Object.freeze(lazyOrdinals),
    chunksVisited: cursor.visited.size,
  })
}

/**
 * Walk a stable captured arena snapshot in `memory` starting at `arenaBase` using `map`.
 * Never call on live shared memory while peer threads can write.
 */
export function walkArena(
  memory: ArrayBuffer | SharedArrayBuffer | Uint8Array,
  arenaBase: number,
  map: RewindMap,
): ArenaWalk {
  return walkArenaMemory(denseMemory(memory), arenaBase, map)
}

/**
 * Walk a sparse page-indexed captured arena snapshot without materializing a dense copy.
 */
export function walkSparseArena(
  snapshot: SparseArenaSnapshot,
  arenaBase: number,
  map: RewindMap,
): ArenaWalk {
  return walkArenaMemory(sparseMemory(snapshot), arenaBase, map)
}
