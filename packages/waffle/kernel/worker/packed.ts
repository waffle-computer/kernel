/**
 * What the build writes into a packed program and into its files of copies, and how the kernel reads it. Anybody can write
 * such a file. So this counts only in a program that the page vouches for.
 */
import { WAFFLIFY_REVISION } from "../../core/wasi/prepared-receipt.ts"
import type { FirstMemory } from "./first-memory.ts"
import type { ForkParts } from "./program.ts"
import { Cursor, Section, sections } from "./wasm-code.ts"

/** Of what `pack` makes of a program. Another one may mean other things, so each kernel runs only its own. A new one needs a new `waffleHostInterface`, see `docs/host-abi.md`. */
export const PACK_VERSION = 1

/** What the kernel has to know about a packed program. It is the last section of its file, so a copy of the file still runs. */
export interface Packed {
  readonly version: number
  /** Of the tool that had prepared the program, and that also made its copies. */
  readonly tool: number
  readonly id: string
  readonly first: Omit<FirstMemory, "bytes">
  readonly again: boolean
  readonly shared: boolean
  readonly long: boolean
  readonly fork: ForkParts | undefined
  /**
   * Names what the build made together: the program and its files of copies. Another program has other numbers for the
   * same functions, and another list puts other functions into each file.
   */
  readonly build: string
}
const SECTION = "waffle.start"
const LAST = `"waffle":"prepared"}`
/** A small second module is part of the packed program. A large one is a file of its own. */
export const FORK_SECTION = "waffle.fork"
/** Every file of copies says which build it is from. */
export const BUILD_SECTION = "waffle.build"

const textOf = (bytes: AllowSharedBufferSource | undefined): string =>
  new TextDecoder().decode(bytes)

export const isPacked = (source: Uint8Array): boolean => textOf(source.slice(-LAST.length)) === LAST
/** The name and the content of that section. */
export const sectionOf = (
  about: Omit<Packed, "version" | "tool">,
): readonly [name: string, content: string] => {
  const packed: Packed = { version: PACK_VERSION, tool: WAFFLIFY_REVISION, ...about }
  return [SECTION, `${JSON.stringify(packed).slice(0, -1)},${LAST}`]
}
export const isPackedModule = (module: WebAssembly.Module): boolean =>
  WebAssembly.Module.customSections(module, SECTION).length > 0
export const packedOf = (module: WebAssembly.Module): Packed =>
  JSON.parse(textOf(WebAssembly.Module.customSections(module, SECTION)[0])) as Packed

/** Why a packed program can't run here, for a person who can do something about it. */
export class PackedError extends WebAssembly.CompileError {
  override readonly name = "PackedError"
}
/** What a person has to know about a packed program that is older or newer than this kernel, or undefined when it fits. */
export function versionProblem({ version, tool }: Packed): string | undefined {
  if (version === PACK_VERSION && tool === WAFFLIFY_REVISION) return undefined
  return (
    `was prepared for another version of this runtime (format ${version}, wafflify revision ${tool}; this ` +
    `runtime runs format ${PACK_VERSION}, wafflify revision ${WAFFLIFY_REVISION}). Build it again with this runtime's tools.`
  )
}
const OLD_STRANGER =
  "A program in the workspace was prepared for another version of this runtime, so it can't run here. Install it again."
const UNKNOWN_STRANGER =
  "A prepared program in the workspace can't run, because this page has no receipt for it. " +
  "Install it again, or give its receipt to the page in `preparedReceipts`."
/**
 * What a person has to know about a refused file that no page has vouched for, when it says that a build has packed it. Such a
 * file can say what it likes. So nothing else depends on this, and no words of the file are in the text.
 */
export function strangerProblem(source: Uint8Array, error: unknown): string | undefined {
  if (!(error instanceof WebAssembly.CompileError) || !isPacked(source)) return undefined
  try {
    return versionProblem(packedIn(source)) ? OLD_STRANGER : UNKNOWN_STRANGER
  } catch {
    return undefined
  }
}
/** The same as `packedOf`, before it is compiled. */
export function packedIn(source: Uint8Array): Packed {
  const { id, from, end } = sections(source).at(-1)!
  const cursor = new Cursor(source, from)
  if (id !== Section.CUSTOM || cursor.name() !== SECTION)
    throw new WebAssembly.CompileError("a packed program without its last section")
  return JSON.parse(textOf(source.slice(cursor.at, end))) as Packed
}

/** How many files of copies it has beside its own. */
export function filesBeside(source: Uint8Array): number {
  const { fork } = packedIn(source)
  const isInside = sections(source).some(
    ({ id, from }) => id === Section.CUSTOM && new Cursor(source, from).name() === FORK_SECTION,
  )
  return fork && !isInside ? fork.files : 0
}
/** Why the kernel can't run a program that its build has packed, or not with these addresses of its files of copies. */
export function packedProblem(
  source: Uint8Array,
  addresses: readonly string[] | undefined,
): string | undefined {
  if (!isPacked(source)) return undefined
  const problem = versionProblem(packedIn(source))
  if (problem) return problem
  const files = filesBeside(source)
  if (!addresses || addresses.length === files) return undefined
  return `comes with ${files} files of copies for fork, and its receipt has ${addresses.length} addresses`
}
export const forkInside = (module: WebAssembly.Module): ArrayBuffer | undefined =>
  WebAssembly.Module.customSections(module, FORK_SECTION)[0]
/** Which build a file of copies is from. */
export const buildOf = (copies: WebAssembly.Module): string =>
  textOf(WebAssembly.Module.customSections(copies, BUILD_SECTION)[0])
