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

function isShared(buffer: MemoryBuffer): boolean {
  return typeof SharedArrayBuffer === "function" && buffer instanceof SharedArrayBuffer
}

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
function lastingBuffer(memory: ConvertibleMemory): MemoryBuffer {
  const buffer: MemoryBuffer = memory.buffer
  if (!isShared(buffer) || buffer.growable) return buffer
  return memory.toResizableBuffer?.() ?? buffer
}

function growthSign(buffer: MemoryBuffer): GrowthSign {
  if (buffer.growable) return GrowthSign.NEW_LENGTH
  return isShared(buffer) || buffer.resizable ? GrowthSign.NEW_BUFFER : GrowthSign.EMPTY_VIEW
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
  let size: number
  let sign: GrowthSign

  function bind(current: MemoryBuffer): void {
    buffer = current
    size = current.byteLength
    bytes = new Uint8Array(current, 0, size)
    view = new DataView(current, 0, size)
    sign = growthSign(current)
  }

  /**
   * Runs several times in every system call, so it reads what engines inline. Calling a captured
   * getter for `byteLength` made short calls half as slow again in Bun. Guest JavaScript that
   * redefines the property only misleads its own calls about its own memory.
   */
  function refresh(): void {
    // An empty view has no first byte.
    if (sign === GrowthSign.EMPTY_VIEW && bytes[0] !== undefined) return
    const current = sign === GrowthSign.NEW_LENGTH ? buffer : memory.buffer
    if (current === buffer && current.byteLength === size) return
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
