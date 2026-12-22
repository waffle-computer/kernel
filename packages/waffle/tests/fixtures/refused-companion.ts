import { WAFFLIFY_INITIAL_PAGES } from "../../memory/wafflify-limits.js"
import { compileWat } from "./preview1-runtime.js"

/** A complete module whose only function leaves an `i32` that its type does not return. */
export const REFUSED_COMPANION = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 10, 6, 1, 4, 0, 0x41, 0, 0x0b,
])
const OUTPUT = 16
const INPUT = 1024

const watBytes = (bytes: Uint8Array) =>
  Array.from(bytes, (byte) => `\\${byte.toString(16).padStart(2, "0")}`).join("")

/** A driver with the functions of `wafflify.wasm` that answers every program with that module. */
export function refusedCompanionDriver(): Promise<Uint8Array<ArrayBuffer>> {
  const returns = (name: string, value: number) =>
    `(func (export "${name}") (result i32) (i32.const ${value}))`
  return compileWat(
    "refused-companion-driver.wat",
    `(module
      (import "env" "memory" (memory ${WAFFLIFY_INITIAL_PAGES}))
      (data (i32.const ${OUTPUT}) "${watBytes(REFUSED_COMPANION)}")
      (func (export "allocate") (param i32) (result i32) (i32.const ${INPUT}))
      ${returns("synthesize_companion", 1)}
      ${returns("output", OUTPUT)}
      ${returns("output_len", REFUSED_COMPANION.byteLength)}
      ${returns("message", 0)}
      ${returns("message_len", 0)}
      ${returns("exhausted", 0)})`,
  )
}
