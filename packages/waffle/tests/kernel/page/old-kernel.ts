/** The package's kernel, as another build could have left it at the same address. */
import { BRIDGE_SECTION } from "../../../kernel/abi/module-shape.ts"
import { KERNEL_BUILD } from "../../../kernel/core/kernel-build.ts"
import { CORE_FILE, type LANES_FILE } from "../../../kernel/core/source.ts"
import type { EXCHANGE_FILE } from "../../../kernel/shared-memory/exchange/contract.ts"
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

/** Its tables and imports are the same, and only its build is another one. */
export async function kernelOfAnotherBuild(
  file: typeof CORE_FILE | typeof LANES_FILE | typeof EXCHANGE_FILE = CORE_FILE,
): Promise<Uint8Array<ArrayBuffer>> {
  const module = await Bun.file(new URL(file, CURRENT)).bytes()
  const at = Buffer.from(module.buffer).lastIndexOf(KERNEL_BUILD)
  if (at < 0) throw new Error("the kernel doesn't say of which build it is")
  module[at]! ^= 1
  return module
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
/** From this place on, it wants its functions from a module of imports that no page offers. */
function askElsewhere(text: Buffer, from: number): void {
  const [before, after] = [named(OFFERED), named(UNKNOWN)]
  for (let at = text.indexOf(before, from); at >= 0; at = text.indexOf(before, at))
    text.set(after, at)
}
/** Only the small module in it, beside programs, wants other imports. */
export async function kernelWithOtherBridge(): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = await Bun.file(CURRENT).bytes()
  const text = Buffer.from(bytes.buffer)
  askElsewhere(text, text.lastIndexOf(named(BRIDGE_SECTION)))
  const module = new WebAssembly.Module(bytes)
  const [bridge] = WebAssembly.Module.customSections(module, BRIDGE_SECTION)
  const isOther = (bytes: Uint8Array): boolean => Buffer.from(bytes).includes(named(UNKNOWN))
  if (!bridge || !isOther(new Uint8Array(bridge))) throw new Error("the bridge is as it was")
  if (WebAssembly.Module.imports(module).some(({ module }) => module === UNKNOWN))
    throw new Error("the kernel itself wants other imports")
  return bytes
}
/** All of it wants other imports, as the builds for tests do. */
export async function kernelWithOtherImports(): Promise<Uint8Array<ArrayBuffer>> {
  const bytes = await Bun.file(CURRENT).bytes()
  askElsewhere(Buffer.from(bytes.buffer), 0)
  const wanted = WebAssembly.Module.imports(new WebAssembly.Module(bytes))
  if (!wanted.some(({ module }) => module === UNKNOWN))
    throw new Error("the kernel wants nothing from its host")
  return bytes
}
