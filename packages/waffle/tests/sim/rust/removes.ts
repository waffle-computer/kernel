/**
 * JavaScript has no vectors to hand over, and the kernel's module takes the path of a name that goes in four of them. In the system the
 * part beside a program calls it, and here this small module does. It calls remove or mknod with the 64 bytes at `path`.
 */
import { AT_CWD } from "../../../kernel/abi/calls.ts"

const [I32, V128] = [0x7f, 0x7b] as const
const [FUNCTION, MEMORY] = [0, 2] as const
const Section = { TYPE: 1, IMPORT: 2, FUNCTION: 3, EXPORT: 7, CODE: 10 } as const
const Code = { CALL: 0x10, END: 0x0b, LOCAL_GET: 0x20, I32_CONST: 0x41 } as const
/** `v128.load` of a place that may have any address. */
const LOAD = [0xfd, 0, 0] as const
const VECTORS = [0, 16, 32, 48] as const
/** Shared, with a largest size: 1 page and 65536. */
const LIMITS = [3, 1, 0x80, 0x80, 0x04] as const

type Bytes = readonly number[]
const many = (items: readonly Bytes[]): Bytes => [items.length].concat(items.flat())
const sized = (bytes: Bytes): Bytes => [bytes.length].concat(bytes)
const text = (name: string): Bytes => sized(Array.from(name, (letter) => letter.charCodeAt(0)))
const section = (id: number, items: readonly Bytes[]): Bytes => [id].concat(sized(many(items)))
/** Of a number from -64 to 63. */
const constant = (value: number): Bytes => [Code.I32_CONST, value & 0x7f]
const local = (index: number): Bytes => [Code.LOCAL_GET, index]
const typeOf = (given: Bytes): Bytes => [0x60].concat(sized(given), sized([I32]))

const [CALLER, BYTES, PATH, MODE] = [0, 1, 2, 3] as const
const body = [0].concat(
  local(CALLER),
  constant(AT_CWD),
  local(MODE),
  local(BYTES),
  VECTORS.flatMap((offset) => local(PATH).concat(LOAD, offset)),
  [Code.CALL, 0, Code.END],
)
const CHANGE = typeOf([I32, I32, I32, I32, V128, V128, V128, V128])
const code = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
  section(Section.TYPE, [CHANGE, typeOf([I32, I32, I32, I32])]),
  section(Section.IMPORT, [
    text("kernel").concat(text("memory"), MEMORY, LIMITS),
    text("kernel").concat(text("change"), FUNCTION, 0),
  ]),
  section(Section.FUNCTION, [[1]]),
  section(Section.EXPORT, [text("change").concat(FUNCTION, 1)]),
  section(Section.CODE, [sized(body)]),
)

type Changes = (caller: number, bytes: number, path: number, mode: number) => number
function changeOf(change: WebAssembly.ExportValue, memory: WebAssembly.Memory): Changes {
  const module = new WebAssembly.Module(Uint8Array.from(code))
  return new WebAssembly.Instance(module, { kernel: { memory, change } }).exports.change as Changes
}
export function makesOf(offered: WebAssembly.Exports, memory: WebAssembly.Memory): Changes {
  return changeOf(offered.mknod!, memory)
}

export type Removes = (caller: number, bytes: number, path: number) => number
/** Takes away the name of a file. It is for the module that offers these functions. */
export function removesOf(offered: WebAssembly.Exports, memory: WebAssembly.Memory): Removes {
  const remove = changeOf(offered.remove!, memory)
  return (caller, bytes, path) => remove(caller, bytes, path, 0)
}
