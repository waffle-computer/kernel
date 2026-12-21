/** Minimal valid Wasm module importing `runtime_media.open(i32, i32) -> i32`. */
export function buildMediaImportingWasm(): Uint8Array {
  const mod = new TextEncoder().encode("runtime_media")
  const fn = new TextEncoder().encode("open")
  const typeSection = [0x01, 0x07, 0x01, 0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f]
  const importPayload = [0x01, mod.length, ...mod, fn.length, ...fn, 0x00, 0x00]
  const importSection = [0x02, importPayload.length, ...importPayload]
  return new Uint8Array([
    0x00,
    0x61,
    0x73,
    0x6d,
    0x01,
    0x00,
    0x00,
    0x00,
    ...typeSection,
    ...importSection,
  ])
}
