/**
 * What a program needs before it can run: prepared, and compiled. A second module, which its forked processes go on in,
 * follows when it first forks. The first and the third step always give the same result, so `pack.ts` does them once, when
 * the programs are built. Only a program that somebody brings along is prepared here.
 */
import { ContinuationAbi } from "../../packages/waffle/interrupt/continuation-abi.ts"
import { extractRewindMap, lazyOrdinalsOf } from "../../packages/waffle/interrupt/rewind-map.ts"
import type { FirstMemory } from "./first-memory.ts"
import { prepare, prepareCompanion } from "./prepare.ts"
import { type Compiled, type ForkParts, wantedBy } from "./program.ts"

export type Synthesize = (source: Uint8Array) => Uint8Array

/** What the kernel has to know about a packed program. It is the last section of its file, so a copy of the file still runs. */
export interface Packed {
  readonly id: string
  readonly first: Omit<FirstMemory, "bytes">
  readonly again: boolean
  readonly shared: boolean
  readonly fork: ForkParts | undefined
}
const SECTION = "waffle.start"
const LAST = `"waffle":"prepared"}`
export const isPacked = (source: Uint8Array): boolean => new TextDecoder().decode(source.slice(-LAST.length)) === LAST
export const packedOf = (module: WebAssembly.Module): Packed => JSON.parse(new TextDecoder().decode(WebAssembly.Module.customSections(module, SECTION)[0])) as Packed
/** The name and the content of that section. */
export const sectionOf = (packed: Packed): readonly [string, string] => [SECTION, `${JSON.stringify(packed).slice(0, -1)},${LAST}`]
/** A small second module is part of the packed program. A large one is a file of its own. */
export const FORK_SECTION = "waffle.fork"
export const forkInside = (module: WebAssembly.Module): ArrayBuffer | undefined => WebAssembly.Module.customSections(module, FORK_SECTION)[0]

export async function compile(id: number, source: Uint8Array<ArrayBuffer>, checked = false): Promise<Compiled> {
  if (isPacked(source)) return unpack(id, await WebAssembly.compile(source))
  const { bytes, first, again, shared } = prepare(source, checked)
  const module = await WebAssembly.compile(bytes)
  return { id, module, first, again, shared, fork: forkPartsOf(module, source) }
}
/** The same without a turn of the event loop, for a Worker whose programs do not suspend. */
export function compileNow(id: number, source: Uint8Array<ArrayBuffer>, checked = false): Compiled {
  if (isPacked(source)) return unpack(id, new WebAssembly.Module(source))
  const { bytes, first, again, shared } = prepare(source, checked)
  const module = new WebAssembly.Module(bytes)
  return { id, module, first, again, shared, fork: forkPartsOf(module, source) }
}
function unpack(id: number, module: WebAssembly.Module): Compiled {
  const { first, again, shared, fork } = packedOf(module)
  return { id, module, first: { ...first, bytes: new Uint8Array(0) }, again, shared, fork }
}
export function forkPartsOf(module: WebAssembly.Module, source: Uint8Array<ArrayBuffer>): ForkParts | undefined {
  if (!wantedBy(module).some(({ name }) => name === ContinuationAbi.imports.fork_reserve)) return undefined
  const map = extractRewindMap(source)
  const { getGlobals, setGlobals } = map.accessors[0]!
  return {
    ordinals: lazyOrdinalsOf(map),
    stackPointer: getGlobals.indexOf(map.savedGlobals[0]!.index),
    started: getGlobals.indexOf(map.startedGlobal!),
    setMode: setGlobals.indexOf(map.modeGlobal!),
  }
}
/** The bytes of the second module, for `bash` a tenth of a second of work. */
export const companionOf = (source: Uint8Array, synthesize: Synthesize): Uint8Array<ArrayBuffer> => prepareCompanion(synthesize(source))
