import { Cursor } from "./code.js"
import { WasmDataSegment, WasmOp, WasmSection } from "./wasm-format.js"

const DEFAULT_MEMORY = 0

/** Memory bytes `[start, end)` that instantiating a module may write. */
export interface ActiveDataRange {
  readonly start: number
  readonly end: number
}

/** An `i32.const` offset. Any other expression has no value until the module is instantiated. */
function constantOffset(cursor: Cursor): number | undefined {
  if (cursor.byte() !== WasmOp.I32Const) return undefined
  const offset = cursor.i32()
  return cursor.byte() === WasmOp.End ? offset : undefined
}

/**
 * The smallest range holding every active data segment of a module's own memory, so segment order
 * and overlap do not matter. `undefined` means the bytes instantiation writes are not known: the
 * module has a start function, an offset that is not a plain constant, or a segment form this
 * reader does not know.
 */
export function activeDataRange(
  sections: ReadonlyMap<number, Uint8Array>,
  invalid: (reason: string) => never,
): ActiveDataRange | undefined {
  if (sections.has(WasmSection.Start)) return undefined
  const cursor = new Cursor(sections.get(WasmSection.Data) ?? Uint8Array.of(0), invalid)
  let start = Infinity
  let end = 0
  for (let remaining = cursor.leb(); remaining > 0; remaining--) {
    const flags = cursor.leb()
    if (flags > WasmDataSegment.ActiveMemory) return undefined
    if (flags === WasmDataSegment.ActiveMemory && cursor.leb() !== DEFAULT_MEMORY) return undefined
    const passive = flags === WasmDataSegment.Passive
    const offset = passive ? 0 : constantOffset(cursor)
    if (offset === undefined) return undefined
    const length = cursor.leb()
    cursor.skip(length)
    if (passive || length === 0) continue
    start = Math.min(start, offset)
    end = Math.max(end, offset + length)
  }
  if (cursor.at !== cursor.bytes.length) invalid("trailing data section bytes")
  return Object.freeze({ start: Math.min(start, end), end })
}
