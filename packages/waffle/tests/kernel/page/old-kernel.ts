/** The package's kernel, as another build could have left it at the same address. */
import { CORE_FILE } from "../../../kernel/core/source.ts"
import { TABLES_VERSION } from "../../../kernel/tables-version.ts"

const CURRENT = new URL(`../../../kernel/core/${CORE_FILE}`, import.meta.url)
const I32_CONST = 0x41
const END = 0x0b
const GROUP_BITS = 7
const GROUP = 0x7f
const SIGN = 0x40
const MORE = 0x80

/** A signed number as a module writes it, seven bits at a time. */
function signed(value: number): number[] {
  const byte = value & GROUP
  const rest = value >> GROUP_BITS
  const isLast = rest === (byte & SIGN ? -1 : 0)
  return isLast ? [byte] : [byte | MORE].concat(signed(rest))
}

/** It says that it was built for other tables. */
export async function oldKernel(): Promise<Uint8Array<ArrayBuffer>> {
  const module = await Bun.file(CURRENT).bytes()
  const version = Buffer.from([I32_CONST].concat(signed(TABLES_VERSION), END))
  const at = Buffer.from(module.buffer).indexOf(version)
  if (at < 0) throw new Error("the kernel doesn't say its version as a number")
  module[at + 1]! ^= 1
  return module
}
/** Of the same length, so that the module stays whole. */
const [OFFERED, UNKNOWN] = ["host", "sims"]
const named = (name: string): Buffer => Buffer.from(`${String.fromCharCode(name.length)}${name}`)
/** It wants its functions from a module of imports that no page offers, as the builds for tests do. */
export async function kernelWithOtherImports(): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = await Bun.file(CURRENT).bytes()
  const text = Buffer.from(bytes.buffer)
  const [before, after] = [named(OFFERED), named(UNKNOWN)]
  for (let at = text.indexOf(before); at >= 0; at = text.indexOf(before, at)) text.set(after, at)
  const wanted = WebAssembly.Module.imports(new WebAssembly.Module(bytes))
  if (!wanted.some(({ module }) => module === UNKNOWN))
    throw new Error("the kernel wants nothing from its host")
  return bytes
}
