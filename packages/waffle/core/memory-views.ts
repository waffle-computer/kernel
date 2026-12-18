import { Uint8ArrayConstructor, weakMapGet, weakMapSet } from "../proc/intrinsics/core.js"
import {
  DataViewConstructor,
  memoryBufferKind,
  type MemoryBufferKind,
  wasmMemoryBuffer,
} from "../proc/intrinsics/host.js"

/**
 * Views over one guest memory. Take them again for each use instead of keeping them: each call
 * returns a view that covers every page the memory has, including pages another thread just added.
 */
export interface MemoryViews {
  bytes(): Uint8Array
  view(): DataView
  range(ptr: number, length: number): Uint8Array
}

const hosts = new WeakMap<WebAssembly.Memory, MemoryViews>()

/** What shows that a memory has outgrown the kept views. */
const GrowthSign = {
  /** Growth detaches a private memory's buffer, which empties the kept view. */
  EMPTY_VIEW: 0,
  /** Growth makes the same buffer longer, in every thread at once. */
  NEW_LENGTH: 1,
  /** Growth replaces the buffer, or makes it longer if the embedder made the memory resizable. */
  NEW_BUFFER: 2,
} as const
type GrowthSign = (typeof GrowthSign)[keyof typeof GrowthSign]

type MemoryBuffer = ArrayBuffer | SharedArrayBuffer
type ConvertibleMemory = WebAssembly.Memory & { toResizableBuffer?(): MemoryBuffer }

/**
 * A shared memory's one growable buffer, where the engine has them. Its length is right the moment
 * any thread grows the memory, and it saves a new buffer object for each growth, which
 * JavaScriptCore charges at the memory's full size and may collect garbage for.
 *
 * Do not convert a private memory too, although that would save about 0.2 ms for each growth in
 * Bun: in Bun 1.4.4 any view of a resizable private memory can crash the process, even one with
 * an explicit length. Once JavaScriptCore counts those references safely, it can have one buffer
 * as well.
 */
function lastingBuffer(memory: ConvertibleMemory, kind: MemoryBufferKind): MemoryBuffer {
  const buffer = wasmMemoryBuffer(memory)
  if (!kind.shared || kind.growsInPlace(buffer)) return buffer
  return memory.toResizableBuffer?.() ?? buffer
}

function growthSign(buffer: MemoryBuffer, kind: MemoryBufferKind): GrowthSign {
  const growsInPlace = kind.growsInPlace(buffer)
  if (kind.shared) return growsInPlace ? GrowthSign.NEW_LENGTH : GrowthSign.NEW_BUFFER
  return growsInPlace ? GrowthSign.NEW_BUFFER : GrowthSign.EMPTY_VIEW
}

/**
 * The views of `memory`, one set per memory.
 *
 * Every view has an explicit length. One that follows a growable buffer's length would need no
 * check here, but JavaScriptCore counts references to such a buffer without a lock while its
 * optimizing compiler reads the view's length, and can free a buffer that is still in use. See
 * docs/shared-memory.md.
 */
export function memoryViews(memory: WebAssembly.Memory): MemoryViews {
  const existing = weakMapGet(hosts, memory)
  if (existing) return existing
  const kind = memoryBufferKind(wasmMemoryBuffer(memory))
  let buffer: MemoryBuffer
  let bytes: Uint8Array
  let view: DataView
  let size: number
  let sign: GrowthSign

  function bind(current: MemoryBuffer): void {
    buffer = current
    size = kind.byteLength(current)
    bytes = new Uint8ArrayConstructor(current, 0, size)
    view = new DataViewConstructor(current, 0, size)
    sign = growthSign(current, kind)
  }

  /**
   * Runs several times in every system call, so it reads what engines inline. Calling the captured
   * getter for `byteLength` made a short call a third slower in Bun. Guest JavaScript that
   * redefines the property only misleads its own calls about its own memory.
   */
  function refresh(): void {
    // An empty view has no first byte.
    if (sign === GrowthSign.EMPTY_VIEW && bytes[0] !== undefined) return
    const current = sign === GrowthSign.NEW_LENGTH ? buffer : wasmMemoryBuffer(memory)
    if (current === buffer && current.byteLength === size) return
    bind(current)
  }

  bind(lastingBuffer(memory, kind))
  const views: MemoryViews = {
    bytes: () => {
      refresh()
      return bytes
    },
    view: () => {
      refresh()
      return view
    },
    // The engine rejects a range outside the memory.
    range: (ptr, length) => {
      refresh()
      return new Uint8ArrayConstructor(buffer, ptr, length)
    },
  }
  weakMapSet(hosts, memory, views)
  return views
}
