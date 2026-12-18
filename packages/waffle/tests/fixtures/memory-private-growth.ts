import { memoryViews, type MemoryViewOptions } from "../../core/memory-views.ts"

const PAGE = 65536
const MARK = 42

/**
 * (module
 *   (import "env" "memory" (memory 1))
 *   (import "env" "use" (func $use (param i32)))
 *   (func (export "grow")
 *     (call $use (i32.mul (memory.grow (i32.const 1)) (i32.const 65536)))))
 */
const GROWER = Uint8Array.from(
  atob(
    "AGFzbQEAAAABCAJgAX8AYAAAAhkCA2VudgZtZW1vcnkCAAEDZW52A3VzZQAAAwIBAQcIAQRncm93AAEKDwENAEEBQABBgIAEbBAACw==",
  ),
  (byte) => byte.charCodeAt(0),
)

/**
 * A guest with a private memory that adds a page and passes its address to an import, which adds
 * one more page itself. Returns how often the import's views did not reach a new page.
 */
export async function missedPrivatePages(
  memory: WebAssembly.Memory,
  growths: number,
  options?: MemoryViewOptions,
): Promise<number> {
  const size = memory.buffer.byteLength + 2 * growths * PAGE
  const views = memoryViews(memory, options)
  let missed = 0
  const reach = (address: number): void => {
    views.bytes()[address] = MARK
    if (views.view().byteLength !== address + PAGE) missed++
    if (views.range(address, 1)[0] !== MARK) missed++
    if (new Uint8Array(memory.buffer)[address] !== MARK) missed++
  }
  const use = (address: number): void => {
    reach(address)
    reach(memory.grow(1) * PAGE)
  }
  const { instance } = await WebAssembly.instantiate(GROWER, { env: { memory, use } })
  const grow = instance.exports.grow as () => void
  for (let grown = 0; grown < growths; grown++) grow()
  if (memory.buffer.byteLength !== size) missed++
  return missed
}
