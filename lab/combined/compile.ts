/**
 * What a program needs before it can run: prepared, compiled, and with the second module that its forks continue in. All
 * of this can be done ahead of time (`lab/start/pack.ts`), so only a Worker that gets unprepared programs loads this file.
 */
import { ContinuationAbi } from "../../packages/waffle/interrupt/continuation-abi.ts"
import { extractRewindMap, lazyOrdinalsOf } from "../../packages/waffle/interrupt/rewind-map.ts"
import { prepare, prepareCompanion } from "./prepare.ts"
import { type Compiled, type ForkParts, wantedBy } from "./program.ts"

export type Synthesize = (source: Uint8Array) => Uint8Array

export async function compile(id: number, source: Uint8Array<ArrayBuffer>, synthesize: Synthesize, checked = false): Promise<Compiled> {
  const { bytes, first, again, shared } = prepare(source, checked)
  const module = await WebAssembly.compile(bytes)
  const parts = forkPartsOf(module, source, synthesize)
  const fork = parts && { ...parts.known, companion: await WebAssembly.compile(parts.companion) }
  return { id, module, first, again, shared, fork }
}
/** The same without a turn of the event loop, for a Worker whose programs do not suspend. */
export function compileNow(id: number, source: Uint8Array<ArrayBuffer>, synthesize: Synthesize, checked = false): Compiled {
  const { bytes, first, again, shared } = prepare(source, checked)
  const module = new WebAssembly.Module(bytes)
  const parts = forkPartsOf(module, source, synthesize)
  return { id, module, first, again, shared, fork: parts && { ...parts.known, companion: new WebAssembly.Module(parts.companion) } }
}
export function forkPartsOf(module: WebAssembly.Module, source: Uint8Array<ArrayBuffer>, synthesize: Synthesize): { companion: Uint8Array<ArrayBuffer>; known: Omit<ForkParts, "companion"> } | undefined {
  if (!wantedBy(module).some(({ name }) => name === ContinuationAbi.imports.fork_reserve)) return undefined
  const map = extractRewindMap(source)
  const ordinals = lazyOrdinalsOf(map)
  const companion = prepareCompanion(synthesize(source))
  const { getGlobals, setGlobals } = map.accessors[0]!
  return { companion, known: {
    ordinals,
    stackPointer: getGlobals.indexOf(map.savedGlobals[0]!.index),
    started: getGlobals.indexOf(map.startedGlobal!),
    setMode: setGlobals.indexOf(map.modeGlobal!),
  } }
}
