/**
 * Views over one guest memory. Take them again for each use instead of keeping them: each call
 * returns a view that covers every page the memory has, including pages another thread just added.
 */
export interface MemoryViews {
  bytes(): Uint8Array
  view(): DataView
  range(ptr: number, length: number): Uint8Array
}

export interface MemoryViewOptions {
  /**
   * Keep one resizable buffer for a private memory, under views that follow its length. The
   * default is true in every engine that has not crashed with it.
   */
  readonly resizePrivateMemory?: boolean
}

const hosts = new WeakMap<WebAssembly.Memory, MemoryViews>()

/**
 * Whether a private memory gets one buffer that grows in place. That saves a new buffer object for
 * each growth, which costs JavaScriptCore up to 0.4 ms.
 *
 * Not in Bun: in Bun 1.4.4 any view of a resizable private memory can crash the process, even one
 * with an explicit length, because JavaScriptCore counts references to the buffer without a lock.
 * Remove this exception when the Bun release Waffle pins contains the engine's fix. WebKit has the
 * same unsafe code. It has not crashed in our runs, and Safari itself was not tested; if it does
 * crash, make this `false` for every engine.
 *
 * Bun's global can be neither replaced nor deleted, so a guest cannot turn this on there.
 */
const RESIZE_PRIVATE_MEMORY = typeof (globalThis as { Bun?: unknown }).Bun === "undefined"

/** What shows that a memory has outgrown the kept views. */
const GrowthSign = Object.freeze({
  /** Growth detaches a private memory's buffer, which empties the kept view. */
  EMPTY_VIEW: 0,
  /** Growth makes the same buffer longer, in every thread at once. */
  NEW_LENGTH: 1,
  /** Growth replaces the buffer or makes it longer, and only `memory.buffer` tells which. */
  NEW_BUFFER: 2,
} as const)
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
 * One buffer for the memory's whole life, where the engine has them and handles them safely. The
 * length of a shared one is right the moment any thread grows the memory.
 */
function lastingBuffer(memory: ConvertibleMemory, resizePrivateMemory: boolean): MemoryBuffer {
  const buffer: MemoryBuffer = memory.buffer
  if (buffer.growable || buffer.resizable) return buffer
  if (!isShared(buffer) && !resizePrivateMemory) return buffer
  try {
    return memory.toResizableBuffer?.() ?? buffer
  } catch {
    // Chromium and Firefox refuse a memory without a maximum.
    return buffer
  }
}

function growthSign(buffer: MemoryBuffer): GrowthSign {
  if (buffer.growable) return GrowthSign.NEW_LENGTH
  return isShared(buffer) || buffer.resizable ? GrowthSign.NEW_BUFFER : GrowthSign.EMPTY_VIEW
}

/**
 * Views that follow the length of a private memory's resizable buffer, so no call checks for
 * growth. Explicit lengths are no safer for such a memory and would only add that check. An
 * embedder must not return the memory to fixed length, which would detach the buffer.
 */
function followingViews(memory: WebAssembly.Memory, buffer: MemoryBuffer): MemoryViews {
  const bytes = new Uint8Array(buffer)
  const view = new DataView(buffer)
  return {
    bytes: () => bytes,
    view: () => view,
    range: (ptr, length) => new Uint8Array(memory.buffer, ptr, length),
  }
}

/**
 * Views with an explicit length, renewed when the memory has grown. Ones that follow a growable
 * buffer's length would need no check, but JavaScriptCore counts references to such a buffer
 * without a lock while its optimizing compiler reads the view's length, and can free a buffer that
 * is still in use. See docs/shared-memory.md.
 */
function renewedViews(memory: WebAssembly.Memory, initial: MemoryBuffer): MemoryViews {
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

  bind(initial)
  return {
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
}

/** The views of `memory`, one set per memory: the first call's options decide for all. */
export function memoryViews(
  memory: WebAssembly.Memory,
  { resizePrivateMemory = RESIZE_PRIVATE_MEMORY }: MemoryViewOptions = {},
): MemoryViews {
  const existing = hosts.get(memory)
  if (existing) return existing
  const buffer = lastingBuffer(memory, resizePrivateMemory)
  const follows = resizePrivateMemory && buffer.resizable === true
  const views = follows ? followingViews(memory, buffer) : renewedViews(memory, buffer)
  hosts.set(memory, views)
  return views
}
