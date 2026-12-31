/**
 * JavaScript has no vectors to hand over, and the kernel's module takes the path of a name that goes in four of them. In the system the
 * part beside a program calls it, and here these small modules do. One calls remove or mknod with the 64 bytes at `path`. The other two
 * call rename and link with those at two paths.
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

const numbers = (count: number): Bytes => Array.from({ length: count }, () => I32)
/** The 64 bytes at the address in this parameter. */
const vectorsAt = (index: number): Bytes =>
  VECTORS.flatMap((offset) => local(index).concat(LOAD, offset))
/** A module that offers one function. It passes its parameters, which are all `I32`, on to an imported one with `types`. */
function passesOn(given: number, types: Bytes, body: Bytes): Uint8Array<ArrayBuffer> {
  const code = [0].concat(body, [Code.CALL, 0, Code.END])
  return Uint8Array.from(
    [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0].concat(
      section(Section.TYPE, [typeOf(types), typeOf(numbers(given))]),
      section(Section.IMPORT, [
        text("kernel").concat(text("memory"), MEMORY, LIMITS),
        text("kernel").concat(text("change"), FUNCTION, 0),
      ]),
      section(Section.FUNCTION, [[1]]),
      section(Section.EXPORT, [text("change").concat(FUNCTION, 1)]),
      section(Section.CODE, [sized(code)]),
    ),
  )
}
function changeOf(
  code: Uint8Array<ArrayBuffer>,
  change: WebAssembly.ExportValue,
  memory: WebAssembly.Memory,
): WebAssembly.ExportValue {
  const module = new WebAssembly.Module(code)
  return new WebAssembly.Instance(module, { kernel: { memory, change } }).exports.change!
}

const PATH_TYPES: Bytes = [V128, V128, V128, V128]
const [CALLER, BYTES, PATH, MODE] = [0, 1, 2, 3] as const
const AT_ONE_PATH = passesOn(
  4,
  numbers(4).concat(PATH_TYPES),
  local(CALLER).concat(constant(AT_CWD), local(MODE), local(BYTES), vectorsAt(PATH)),
)
const [FROM_BYTES, FROM, TO_BYTES, TO] = [1, 2, 3, 4] as const
const AT_TWO_PATHS = passesOn(
  5,
  numbers(5).concat(PATH_TYPES, PATH_TYPES),
  local(CALLER).concat(
    constant(AT_CWD),
    local(FROM_BYTES),
    constant(AT_CWD),
    local(TO_BYTES),
    vectorsAt(FROM),
    vectorsAt(TO),
  ),
)

/** It takes the first path as it is, also when a link is at its end. */
const LINKS_AT_TWO_PATHS = passesOn(
  5,
  numbers(6).concat(PATH_TYPES, PATH_TYPES),
  local(CALLER).concat(
    constant(0),
    constant(AT_CWD),
    local(FROM_BYTES),
    constant(AT_CWD),
    local(TO_BYTES),
    vectorsAt(FROM),
    vectorsAt(TO),
  ),
)

type Changes = (caller: number, bytes: number, path: number, mode: number) => number
export function makesOf(offered: WebAssembly.Exports, memory: WebAssembly.Memory): Changes {
  return changeOf(AT_ONE_PATH, offered.mknod!, memory) as Changes
}

export type Removes = (caller: number, bytes: number, path: number, isDirectory?: number) => number
/** Takes away the name of a file, or of a directory. It is for the module that offers these functions. */
export function removesOf(offered: WebAssembly.Exports, memory: WebAssembly.Memory): Removes {
  const remove = changeOf(AT_ONE_PATH, offered.remove!, memory) as Changes
  return (caller, bytes, path, isDirectory = 0) => remove(caller, bytes, path, isDirectory)
}

export type Renames = (
  caller: number,
  fromBytes: number,
  from: number,
  toBytes: number,
  to: number,
) => number
/** Gives a file another name. Somebody else's file can have that one, and loses it. */
export function renamesOf(offered: WebAssembly.Exports, memory: WebAssembly.Memory): Renames {
  return changeOf(AT_TWO_PATHS, offered.rename!, memory) as Renames
}
/** Gives a file one more name. Nobody may have that yet. */
export function linksOf(offered: WebAssembly.Exports, memory: WebAssembly.Memory): Renames {
  return changeOf(LINKS_AT_TWO_PATHS, offered.link!, memory) as Renames
}
