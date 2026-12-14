import { invalid } from "./metadata.js"
import { WasmSection } from "../memory/wasm-format.js"
import { Cursor, instruction, skipLocals } from "../memory/code.js"

function bodyGrowthFree(code: Cursor): boolean {
  const end = code.leb() + code.at
  skipLocals(code)
  while (code.at < end) if (!instruction(code)) return false
  return true
}

/** True when no function body of `bytes` contains memory.grow. */
export function growthFree(bytes: Uint8Array, member: string): boolean {
  const module = new Cursor(bytes, (reason) => invalid(member, reason))
  module.skip(8)
  while (module.at < bytes.length) {
    const id = module.byte(),
      size = module.leb(),
      end = module.at + size
    if (id !== WasmSection.Code) {
      module.skip(size)
      continue
    }
    const code = new Cursor(bytes.subarray(module.at, end), module.invalid)
    for (let count = code.leb(); count > 0; count--) if (!bodyGrowthFree(code)) return false
    return true
  }
  return true
}
