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

/** What shows that a memory no longer has the buffer and size the kept views were made for. */
const GrowthSign = {
  /** Growth detaches a private memory's buffer, which empties the kept view. */
  EMPTY_VIEW: 0,
  /** Growth gives a shared memory a new buffer object. The old one stays valid, but short. */
  NEW_BUFFER: 1,
  /** The embedder made the memory resizable, so growth changes the length of the same buffer. */
  NEW_LENGTH: 2,
} as const
type GrowthSign = (typeof GrowthSign)[keyof typeof GrowthSign]

/** Whether a buffer's own length can change. TypeScript's ES2023 library has neither property. */
interface BufferGrowth {
  readonly growable?: boolean
  readonly resizable?: boolean
}

function growthSign(buffer: (ArrayBuffer | SharedArrayBuffer) & BufferGrowth): GrowthSign {
  if (buffer.growable || buffer.resizable) return GrowthSign.NEW_LENGTH
  const shared = typeof SharedArrayBuffer === "function" && buffer instanceof SharedArrayBuffer
  return shared ? GrowthSign.NEW_BUFFER : GrowthSign.EMPTY_VIEW
}

/**
 * The views of `memory`, one set per memory.
 *
 * Every view has an explicit length, and the memory keeps its fixed-length buffer. A view that
 * follows a growable buffer's length would need no check here, but JavaScriptCore counts
 * references to such a buffer without a lock while its optimizing compiler reads the view's
 * length, and can free a buffer that is still in use. See docs/shared-memory.md.
 */
export function memoryViews(memory: WebAssembly.Memory): MemoryViews {
  const existing = hosts.get(memory)
  if (existing) return existing
  let buffer: ArrayBuffer | SharedArrayBuffer
  let bytes: Uint8Array
  let view: DataView
  let sign: GrowthSign

  function bind(current: ArrayBuffer | SharedArrayBuffer): void {
    const length = current.byteLength
    buffer = current
    bytes = new Uint8Array(current, 0, length)
    view = new DataView(current, 0, length)
    sign = growthSign(current)
  }

  function refresh(): void {
    if (sign === GrowthSign.EMPTY_VIEW && bytes.length !== 0) return
    const current = memory.buffer
    if (
      current === buffer &&
      (sign !== GrowthSign.NEW_LENGTH || current.byteLength === bytes.length)
    )
      return
    bind(current)
  }

  bind(memory.buffer)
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
