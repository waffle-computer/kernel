import { WAFFLIFY_INITIAL_PAGES } from "../../memory/wafflify-limits.js"

const MEMORY_IMPORT = "\x03env\x06memory"
const MEMORY_KIND = 2
const HAS_MAXIMUM = 1

/** The driver, except that its memory must start one page larger than the runtime makes it. */
export function greedyDriver(driver: Uint8Array<ArrayBuffer>): Uint8Array<ArrayBuffer> {
  const greedy = Buffer.from(driver)
  const limits = Buffer.concat([
    Buffer.from(MEMORY_IMPORT),
    Buffer.of(MEMORY_KIND, HAS_MAXIMUM, WAFFLIFY_INITIAL_PAGES),
  ])
  const at = greedy.indexOf(limits)
  if (at < 0) throw new Error("The driver's memory import was not found")
  greedy[at + limits.length - 1] = WAFFLIFY_INITIAL_PAGES + 1
  return new Uint8Array(greedy)
}

/** `(module (func $f call $f) (start $f))` */
export const recursiveStart = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 3, 2, 1, 0, 8, 1, 0, 10, 6, 1, 4, 0, 16, 0, 11,
])
