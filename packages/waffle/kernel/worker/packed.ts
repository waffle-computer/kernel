/**
 * What the build writes into a packed program, and how the kernel reads it. Anybody can write such a file. So this counts
 * only in a program that the page vouches for.
 */
import { type PreparedIdentity, WAFFLIFY_REVISION } from "../../core/wasi/prepared-receipt.ts"
import { PROGRAM_MAX_MEMORY_PAGES } from "../../memory/shared-memory-limits.ts"
import { type FirstMemory, MEMORY_IMPORT, type OutsideMemory } from "./first-memory.ts"
import { isPacked, PACKED_END } from "./prepare/packed-end.ts"
import type { ForkParts } from "./program.ts"
import {
  Cursor,
  HAS_MAXIMUM,
  Kind,
  limits,
  name,
  Section,
  sections,
  sectionsOfStranger,
} from "./wasm-code.ts"

/** Of what `pack` makes of a program. Another one may mean other things, so each kernel runs only its own. A new one needs a new `waffleHostInterface`, see `docs/host-abi.md`. */
export const PACK_VERSION = 3

/** What the kernel has to know of a program that forks. */
export interface PackedFork extends Omit<ForkParts, "files"> {
  /**
   * What is in each file of copies that the build has made with this program, first the usual one. A copy fits only this
   * program, and it runs with all that the program has. So the page takes no other file, and reads none that is longer.
   * Empty when the copies are inside.
   */
  readonly copies: readonly PreparedIdentity[]
}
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
  readonly fork: PackedFork | undefined
}
const SECTION = "waffle.start"
/** A small second module is part of the packed program. A large one is a file of its own. */
export const FORK_SECTION = "waffle.fork"

const textOf = (bytes: AllowSharedBufferSource | undefined): string =>
  new TextDecoder().decode(bytes)

/** The name and the content of that section. */
export const sectionOf = (
  about: Omit<Packed, "version" | "tool">,
): readonly [name: string, content: string] => {
  const packed: Packed = { version: PACK_VERSION, tool: WAFFLIFY_REVISION, ...about }
  return [SECTION, `${JSON.stringify(packed).slice(0, -1)},${PACKED_END}`]
}
export const isPackedModule = (module: WebAssembly.Module): boolean =>
  WebAssembly.Module.customSections(module, SECTION).length > 0
export const packedOf = (module: WebAssembly.Module): Packed =>
  JSON.parse(textOf(WebAssembly.Module.customSections(module, SECTION)[0])) as Packed

/** Why a packed program can't run here, for a person who can do something about it. */
export class PackedError extends WebAssembly.CompileError {
  override readonly name = "PackedError"
}
const BUILD_AGAIN = "Build it again with this runtime's tools."
/** What a person has to know about a packed program that is older or newer than this kernel, or undefined when it fits. */
export function versionProblem({ version, tool, shared, first }: Packed): string | undefined {
  if (version !== PACK_VERSION || tool !== WAFFLIFY_REVISION)
    return (
      `was prepared for another version of this runtime (format ${version}, wafflify revision ${tool}; this ` +
      `runtime runs format ${PACK_VERSION}, wafflify revision ${WAFFLIFY_REVISION}). ${BUILD_AGAIN}`
    )
  // Earlier tools of the same revision left that out, because no such program could start.
  const isOpen = shared && first.pages > PROGRAM_MAX_MEMORY_PAGES && first.most === undefined
  return isOpen
    ? `begins with ${first.pages} pages of shared memory, and does not say how many it may have. ${BUILD_AGAIN}`
    : undefined
}
const OLD_STRANGER =
  "A program in the workspace was prepared for another version of this runtime, so it can't run here. Install it again."
const UNKNOWN_STRANGER =
  "A prepared program in the workspace can't run, because this page has no receipt for it. " +
  "Install it again, or give its receipt to the page in `preparedReceipts`."
/** How the last section of a packed program begins, and how it begins when it is for this kernel. */
const START = textOf(new Uint8Array(name(SECTION)))
const START_OF_OURS = `${START}{"version":${PACK_VERSION},"tool":${WAFFLIFY_REVISION},`
/**
 * What a person has to know when the kernel refuses this file, which no page has vouched for, and which says that a build has
 * packed it. Such a file can say what it likes, and be of any size. So nothing else depends on this, no words of the file are in
 * the text, and only these few bytes of the section are read.
 */
export function strangerProblem(source: Uint8Array): string | undefined {
  if (!isPacked(source)) return undefined
  const last = sectionsOfStranger(source)?.at(-1)
  if (last?.id !== Section.CUSTOM || last.end !== source.length) return undefined
  const start = textOf(source.subarray(last.from, last.from + START_OF_OURS.length))
  if (!start.startsWith(START)) return undefined
  return start === START_OF_OURS ? UNKNOWN_STRANGER : OLD_STRANGER
}
/** The same as `packedOf`, before it is compiled. The page has to vouch for the file. */
export function packedIn(source: Uint8Array): Packed {
  const { id, from, end } = sections(source).at(-1)!
  const cursor = new Cursor(source, from)
  if (id !== Section.CUSTOM || cursor.name() !== SECTION)
    throw new WebAssembly.CompileError("a packed program without its last section")
  return JSON.parse(textOf(source.slice(cursor.at, end))) as Packed
}
/**
 * The memory that a packed program wants. Its size and its maximum are only in the import, which the build has made the first
 * one. So what the engine has accepted is also what the kernel makes and counts. Throws when it isn't as the build writes it.
 * `source` has to be a valid module.
 */
export function memoryIn(source: Uint8Array, { shared, first }: Packed): OutsideMemory | undefined {
  if (shared) return undefined
  const part = sections(source).find(({ id }) => id === Section.IMPORT)
  const cursor = new Cursor(source, part?.from)
  if (!part || cursor.u32() === 0) return otherMemory()
  const isMemory =
    MEMORY_IMPORT.every((name) => cursor.name() === name) &&
    cursor.byte() === (Kind.MEMORY as number)
  if (!isMemory) return otherMemory()
  const { flags, initial, most } = limits(cursor)
  // What the page counts for the program is `first.pages`, and that happens before there is a memory.
  if (flags & ~HAS_MAXIMUM || initial !== first.pages) return otherMemory()
  return { initial, maximum: most }
}
function otherMemory(): never {
  throw new WebAssembly.CompileError("a packed program with another memory than its build gave it")
}

/** How many files of copies it has beside its own. */
export const filesBeside = (source: Uint8Array): number => packedIn(source).fork?.copies.length ?? 0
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
