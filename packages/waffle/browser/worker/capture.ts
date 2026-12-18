import { rethrowStackExhaustion } from "../../core/control/stack-exhaustion.js"
import { EAGAIN, ENOMEM } from "../../core/control/errno.js"
import { ContinuationAbi as abi } from "../../interrupt/continuation-abi.js"
import {
  ArrayBufferConstructor,
  DataViewConstructor,
  Uint8ArrayConstructor,
  dataViewGetUint32,
  isFailedAllocation,
  typedArraySet,
  wasmMemoryBuffer,
  wasmMemoryByteLength,
} from "../../proc/intrinsics.js"
import { ContinuationFailure } from "./completion.js"
import { ForkError, type LiveBindings, type Runner } from "./continuation.js"
import type { RuntimeWorkerHost } from "./contracts.js"
import { WorkerMessageType } from "./message-types.js"

export function readArena(memory: WebAssembly.Memory, arena: number, generation?: number) {
  const length = wasmMemoryByteLength(memory)
  const { header, chunk, record, static_arena: region } = abi
  if (arena < 0 || arena % region.align || arena + region.bytes > length)
    throw new ContinuationFailure(ForkError.Capture)
  const view = new DataViewConstructor(wasmMemoryBuffer(memory))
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
      const memory = new ArrayBufferConstructor(wasmMemoryByteLength(image.memory))
      allocated = true
      typedArraySet(
        new Uint8ArrayConstructor(memory),
        new Uint8ArrayConstructor(wasmMemoryBuffer(image.memory)),
      )
      post({ type: WorkerMessageType.CAPTURE, snapshot: { ...cursor, memory, id, rooted } }, [
        memory,
      ])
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
