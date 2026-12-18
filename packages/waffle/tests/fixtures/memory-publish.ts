import { memoryViews } from "../../core/memory-views.ts"

const PAGE = 65536
/** The marked byte's place in each new page. */
const MARKED = 7
const MARK = 42
/** Words at the start of the memory. */
const PublishWord = {
  /** Growths the writer has published. The guest spins on it. */
  GROWN: 0,
  /** Growths the reader has asked for. The writer sleeps on it. */
  ASKED: 1,
  /** The address in the page added last. */
  ADDRESS: 2,
  COUNT: 3,
} as const

/**
 * (module
 *   (import "env" "memory" (memory 1 65536 shared))
 *   (import "env" "read" (func $read (param i32)))
 *   (func (export "next") (param $seen i32)
 *     (loop $spin
 *       (br_if $spin (i32.eq (i32.atomic.load (i32.const 0)) (local.get $seen))))
 *     (call $read (i32.load (i32.const 8)))))
 */
const READER = Uint8Array.of(
  ...[0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 1, 127, 0, 2, 29, 2, 3, 101, 110, 118, 6, 109],
  ...[101, 109, 111, 114, 121, 2, 3, 1, 128, 128, 4, 3, 101, 110, 118, 4, 114, 101, 97, 100, 0, 0],
  ...[3, 2, 1, 0, 7, 8, 1, 4, 110, 101, 120, 116, 0, 1, 10, 25, 1, 23, 0, 3, 64, 65, 0, 254, 16, 2],
  ...[0, 32, 0, 70, 13, 0, 11, 65, 8, 40, 2, 0, 16, 0, 11],
)

export interface PublishRequest {
  readonly operation: "publish-memory"
  readonly memory: WebAssembly.Memory
  readonly growths: number
}

export function publishRequest(growths: number): PublishRequest {
  const memory = new WebAssembly.Memory({ initial: 1, maximum: growths + 1, shared: true })
  return { operation: "publish-memory", memory, growths }
}

function words(memory: WebAssembly.Memory): Int32Array {
  return new Int32Array(memory.buffer, 0, PublishWord.COUNT)
}

/** The growing thread: adds a page whenever the reader asks, marks a byte in it and publishes it. */
export function publishPages({ memory, growths }: PublishRequest): void {
  const cells = words(memory)
  for (let grown = 0; grown < growths; grown++) {
    while (Atomics.load(cells, PublishWord.ASKED) === grown)
      Atomics.wait(cells, PublishWord.ASKED, grown)
    const address = memory.grow(1) * PAGE + MARKED
    new Uint8Array(memory.buffer, address, 1)[0] = MARK
    Atomics.store(cells, PublishWord.ADDRESS, address)
    Atomics.store(cells, PublishWord.GROWN, grown + 1)
  }
}

/**
 * The reading thread: a guest that spins until the next page is published and passes its address
 * to an import at once. Returns how often the import's views did not reach the address.
 */
export async function readPublishedPages({ memory, growths }: PublishRequest): Promise<number> {
  const cells = words(memory)
  const views = memoryViews(memory)
  let unreadable = 0
  const read = (address: number): void => {
    if (views.bytes()[address] !== MARK) unreadable++
    if (address >= views.view().byteLength) unreadable++
    if (address >= memory.buffer.byteLength) unreadable++
  }
  const { instance } = await WebAssembly.instantiate(READER, { env: { memory, read } })
  const next = instance.exports.next as (seen: number) => void
  for (let seen = 0; seen < growths; seen++) {
    Atomics.store(cells, PublishWord.ASKED, seen + 1)
    Atomics.notify(cells, PublishWord.ASKED)
    next(seen)
  }
  return unreadable
}
