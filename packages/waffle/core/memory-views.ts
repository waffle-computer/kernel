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

type MemoryBuffer = (ArrayBuffer | SharedArrayBuffer) & {
  readonly growable?: boolean
  readonly resizable?: boolean
}
type ConvertibleMemory = WebAssembly.Memory & { toResizableBuffer?(): MemoryBuffer }

/**
 * A shared memory's one growable buffer, where the engine has them. Its length is right the moment
 * any thread grows the memory, and it saves a new buffer object for each growth, which
 * JavaScriptCore charges at the memory's full size and may collect garbage for.
 */
function lastingBuffer(memory: ConvertibleMemory): MemoryBuffer {
  const buffer: MemoryBuffer = memory.buffer
  const shared = typeof SharedArrayBuffer === "function" && buffer instanceof SharedArrayBuffer
  if (!shared || buffer.growable) return buffer
  return memory.toResizableBuffer?.() ?? buffer
}

function growthSign(buffer: MemoryBuffer): GrowthSign {
  if (buffer.growable) return GrowthSign.NEW_LENGTH
  const shared = typeof SharedArrayBuffer === "function" && buffer instanceof SharedArrayBuffer
  return shared || buffer.resizable ? GrowthSign.NEW_BUFFER : GrowthSign.EMPTY_VIEW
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
  const existing = hosts.get(memory)
  if (existing) return existing
  let buffer: MemoryBuffer
  let bytes: Uint8Array
  let view: DataView
  let sign: GrowthSign

  function bind(current: MemoryBuffer): void {
    const length = current.byteLength
    buffer = current
    bytes = new Uint8Array(current, 0, length)
    view = new DataView(current, 0, length)
    sign = growthSign(current)
  }

  function refresh(): void {
    if (sign === GrowthSign.EMPTY_VIEW && bytes.length !== 0) return
    const current = sign === GrowthSign.NEW_LENGTH ? buffer : memory.buffer
    if (current === buffer && current.byteLength === bytes.length) return
    bind(current)
  }

  bind(lastingBuffer(memory))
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
      return new Uint8Array(buffer, ptr, length)
    },
  }
  hosts.set(memory, views)
  return views
}
