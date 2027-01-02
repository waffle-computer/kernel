import { readFileSync } from "node:fs"

/** store_notes.rs sends the first length followed by both Wasm binaries. */
export function modulePair(): readonly [WebAssembly.Module, WebAssembly.Module] {
  const input = readFileSync(0)
  const split = input.readUInt32LE() + 4
  return [
    new WebAssembly.Module(input.subarray(4, split)),
    new WebAssembly.Module(input.subarray(split)),
  ]
}
