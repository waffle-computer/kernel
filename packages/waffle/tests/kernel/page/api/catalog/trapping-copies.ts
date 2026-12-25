/** A real file of copies for `fork` with one more instruction in each function, so that whoever runs it notices. */
import {
  Cursor,
  HEADER_BYTES,
  joined,
  Op,
  Section,
  sections,
  skipType,
  u32,
} from "../../../../../kernel/worker/wasm-code.ts"

/** Every function traps at once. All other sections stay as they are. */
export function withTraps(module: Uint8Array): Uint8Array<ArrayBuffer> {
  const parts = sections(module).flatMap(({ id, from, end }) => {
    const content = id === Section.CODE ? trapping(module, from) : module.subarray(from, end)
    return [[id].concat(u32(content.length)), content]
  })
  return joined([module.subarray(0, HEADER_BYTES) as ArrayLike<number>].concat(parts))
}
function trapping(module: Uint8Array, from: number): Uint8Array {
  const cursor = new Cursor(module, from)
  const count = cursor.u32()
  const functions = Array.from({ length: count }, () => {
    const size = cursor.u32()
    const begin = cursor.at
    skipLocals(cursor)
    const code = cursor.at
    cursor.at = begin + size
    return [
      u32(size + 1),
      module.subarray(begin, code),
      [Op.UNREACHABLE],
      module.subarray(code, cursor.at),
    ]
  })
  return joined([u32(count) as ArrayLike<number>].concat(functions.flat()))
}
function skipLocals(cursor: Cursor): void {
  for (let left = cursor.u32(); left > 0; left--) {
    cursor.skip()
    skipType(cursor)
  }
}
