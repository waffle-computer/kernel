/**
 * How an import ends a guest. A Wasm `catch_all` catches any JavaScript error but never a trap, so
 * the import throws one that a helper module raised. The same error object works for every guest:
 * each engine marks the object itself as uncatchable.
 */
const TRAP_MODULE = new Uint8Array([
  0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01, 0x04, 0x01, 0x60, 0x00, 0x00, 0x03, 0x02,
  0x01, 0x00, 0x07, 0x08, 0x01, 0x04, 0x74, 0x72, 0x61, 0x70, 0x00, 0x00, 0x0a, 0x05, 0x01, 0x03,
  0x00, 0x00, 0x0b,
])
/** A trap as an error that can be thrown again, with an identity of its own. */
export function raise(): unknown {
  const helper = new WebAssembly.Instance(new WebAssembly.Module(TRAP_MODULE))
  try {
    ;(helper.exports.trap as () => void)()
  } catch (error) {
    return error
  }
  throw new Error("the helper did not trap")
}
export const LEAVE = raise()
