import { EAGAIN, ENOMEM } from "../../core/control/errno.js"
import { ContinuationAbi as abi } from "../../interrupt/continuation-abi.js"
import {
  ArrayBufferConstructor,
  DataViewConstructor,
  Int32ArrayConstructor,
  Uint32ArrayConstructor,
  Uint8ArrayConstructor,
  dataViewGetUint32,
  isFailedAllocation,
  mathFloor,
  rethrowStackExhaustion,
  typedArrayBuffer,
  typedArrayByteLength,
  typedArraySet,
  wasmMemoryBuffer,
  wasmMemoryByteLength,
  wasmMemoryBytes,
} from "../../proc/intrinsics.js"
import { ContinuationFailure } from "./completion.js"
import { ForkError, type LiveBindings, type Runner } from "./continuation-types.js"
import {
  CapturedMemoryKind,
  SPARSE_SNAPSHOT_PAGE_BYTES,
  type CapturedMemory,
  type RuntimeWorkerHost,
} from "./contracts.js"
import { WorkerMessageType } from "./message-types.js"

const UINT32_BYTES = 4
const WORDS_PER_SPARSE_PAGE = SPARSE_SNAPSHOT_PAGE_BYTES / UINT32_BYTES
/** Words tested per branch. `pageHasNonZero` lists them by hand, and a page is a multiple of it. */
const WORDS_PER_TEST = 8
const SPARSE_THRESHOLD_NUMERATOR = 3
const SPARSE_THRESHOLD_DENOMINATOR = 4

/** Most pages are zero and read to the end. 64-bit words would need a BigInt, slower everywhere. */
function pageHasNonZero(words: Int32Array, startWord: number): boolean {
  const endWord = startWord + WORDS_PER_SPARSE_PAGE
  for (let i = startWord; i < endWord; i += WORDS_PER_TEST) {
    const low = words[i]! | words[i + 1]! | words[i + 2]! | words[i + 3]!
    const high = words[i + 4]! | words[i + 5]! | words[i + 6]! | words[i + 7]!
    if ((low | high) !== 0) return true
  }
  return false
}

function scanNonZeroPages(
  sourceBuffer: ArrayBufferLike,
  totalBytes: number,
): { readonly count: number; readonly scratch: Uint32Array<ArrayBuffer> } | undefined {
  if (totalBytes % SPARSE_SNAPSHOT_PAGE_BYTES !== 0) return undefined
  const pageCount = totalBytes / SPARSE_SNAPSHOT_PAGE_BYTES
  const maxSparsePages = mathFloor(
    (pageCount * SPARSE_THRESHOLD_NUMERATOR) / SPARSE_THRESHOLD_DENOMINATOR,
  )
  const scratch = new Uint32ArrayConstructor(maxSparsePages)
  const words = new Int32ArrayConstructor(sourceBuffer, 0, totalBytes / UINT32_BYTES)
  let count = 0
  for (let page = 0; page < pageCount; page++) {
    if (!pageHasNonZero(words, page * WORDS_PER_SPARSE_PAGE)) continue
    if (count >= maxSparsePages) return undefined
    scratch[count++] = page
  }
  return { count, scratch }
}

function packPrivateMemory(memory: WebAssembly.Memory): {
  readonly captured: CapturedMemory
  readonly transfer: Transferable[]
} {
  const source = wasmMemoryBytes(memory)
  const sourceBuffer = typedArrayBuffer(source)
  const totalBytes = typedArrayByteLength(source)
  const sparse = scanNonZeroPages(sourceBuffer, totalBytes)
  if (!sparse) {
    const data = new ArrayBufferConstructor(totalBytes)
    typedArraySet(new Uint8ArrayConstructor(data, 0, totalBytes), source)
    return {
      captured: { kind: CapturedMemoryKind.DENSE, totalBytes, data },
      transfer: [data],
    }
  }
  const { count, scratch } = sparse
  const dataBytes = count * SPARSE_SNAPSHOT_PAGE_BYTES
  const data = new ArrayBufferConstructor(dataBytes)
  const target = new Uint8ArrayConstructor(data, 0, dataBytes)
  const indexBuffer = new ArrayBufferConstructor(count * UINT32_BYTES)
  const indices = new Uint32ArrayConstructor(indexBuffer, 0, count)
  for (let i = 0; i < count; i++) {
    const page = scratch[i]!
    indices[i] = page
    const chunk = new Uint8ArrayConstructor(
      sourceBuffer,
      page * SPARSE_SNAPSHOT_PAGE_BYTES,
      SPARSE_SNAPSHOT_PAGE_BYTES,
    )
    typedArraySet(target, chunk, i * SPARSE_SNAPSHOT_PAGE_BYTES)
  }
  return {
    captured: {
      kind: CapturedMemoryKind.SPARSE,
      totalBytes,
      pageBytes: SPARSE_SNAPSHOT_PAGE_BYTES,
      indices,
      data,
    },
    transfer: [data, indexBuffer],
  }
}

export function readArena(memory: WebAssembly.Memory, arena: number, generation?: number) {
  const length = wasmMemoryByteLength(memory)
  const { header, chunk, record, static_arena: region } = abi
  if (arena < 0 || arena % region.align || arena + region.bytes > length)
    throw new ContinuationFailure(ForkError.Capture)
  const view = new DataViewConstructor(wasmMemoryBuffer(memory), 0, length)
  const field = (base: number, offset: number) => dataViewGetUint32(view, base + offset, true)
  const first = arena + header.bytes
  const capacity = region.bytes - header.bytes
  const current = field(arena, header.generation)
  if (
    field(arena, header.magic) !== abi.arena_magic ||
    field(arena, header.abi_revision) !== abi.abi_revision ||
    field(arena, header.first_chunk_base) !== first ||
    field(arena, header.first_chunk_capacity) !== capacity ||
    field(first, chunk.capacity) !== capacity ||
    !current ||
    (generation !== undefined && current !== generation)
  )
    throw new ContinuationFailure(ForkError.Capture)
  const top = field(arena, header.top)
  const topChunk = field(arena, header.top_chunk_base)
  if (
    topChunk + chunk.bytes > length ||
    topChunk % region.align ||
    top < topChunk + chunk.bytes + record.trailer_bytes
  )
    throw new ContinuationFailure(ForkError.Capture)
  const limit = topChunk + field(topChunk, chunk.capacity)
  if (top > limit || limit > length) throw new ContinuationFailure(ForkError.Capture)
  return { arena, generation: current, top, topChunk }
}

export function capture(
  image: Runner,
  id: number,
  live: LiveBindings,
  post: RuntimeWorkerHost["postMessage"],
  threaded: boolean,
  beforeFinish?: () => void,
) {
  live.checkActive()
  const address = image.arena() >>> 0
  const cursor = readArena(image.memory, address)
  let errno = 0
  let allocated = false
  try {
    const rooted = live.wasi.state.rootedSnapshot
    if (rooted === undefined) throw new TypeError("missing fork namespace")
    if (threaded) {
      post({ type: WorkerMessageType.CAPTURE, snapshot: { ...cursor, id, rooted } })
    } else {
      const { captured, transfer } = packPrivateMemory(image.memory)
      allocated = true
      post(
        { type: WorkerMessageType.CAPTURE, snapshot: { ...cursor, memory: captured, id, rooted } },
        transfer,
      )
    }
  } catch (error) {
    rethrowStackExhaustion(error)
    errno = !allocated && isFailedAllocation(error) ? ENOMEM : EAGAIN
  }
  if (!errno) beforeFinish?.()
  const result = live.client.continuationFinish(id, errno)
  live.checkActive()
  readArena(image.memory, address, cursor.generation)
  return { arena: address, result }
}
