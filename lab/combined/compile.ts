/**
 * What a program needs before it can run: prepared, compiled, and with the second module that its forks continue in. All
 * of this can be done ahead of time (`lab/start/pack.ts`), so only a Worker that gets unprepared programs loads this file.
 */
import { ContinuationAbi } from "../../packages/waffle/interrupt/continuation-abi.ts"
import { extractRewindMap, lazyOrdinalsOf } from "../../packages/waffle/interrupt/rewind-map.ts"
import { type Admit, admitted } from "./admission.ts"
import { MAIN } from "./first-memory.ts"
import { NONE } from "./kernel/layout.ts"
import { prepare, prepareCompanion, type Prepared } from "./prepare.ts"
import { type Compiled, type ForkParts, wantedBy } from "./program.ts"

export type Synthesize = (source: Uint8Array) => Uint8Array

/** `synthesize` for the programs of the system image. One of the others for a program that nobody vouches for. */
export interface Tools {
  readonly synthesize?: Synthesize
  readonly admit?: Admit
  /** The same in another Worker, which gets the bytes. */
  readonly away?: ((source: Uint8Array<ArrayBuffer>, checked: boolean) => Promise<Prepared>) | undefined
}
/** What a Worker needs whose programs do not suspend. */
export type ToolsHere = Required<Pick<Tools, "synthesize" | "admit">>
/** Each is loaded with the first program that needs it. */
export interface Toolbox extends Pick<Tools, "away"> {
  readonly synthesizer: () => Promise<Synthesize>
  readonly admitter: () => Promise<Admit>
}
/** Preparing so many bytes of code takes an engine about as long as a program's turn. */
const MOST_ADMITTED_HERE = 1 << 17
export async function toolsFor(id: number, bytes: number, { away, admitter, synthesizer }: Toolbox): Promise<Tools> {
  if (id !== NONE) return { synthesize: await synthesizer() }
  return away && bytes > MOST_ADMITTED_HERE ? { away } : { admit: await admitter() }
}
const preparedHere = (source: Uint8Array<ArrayBuffer>, { admit }: Tools, checked: boolean): Prepared =>
  admit ? admitted(source, admit, checked) : prepare(source, checked)

export async function compile(id: number, source: Uint8Array<ArrayBuffer>, tools: Tools, checked = false): Promise<Compiled> {
  const { bytes, first, again, long } = tools.away ? await tools.away(source, checked) : preparedHere(source, tools, checked)
  const module = await WebAssembly.compile(bytes)
  const parts = forkPartsOf(module, source, tools)
  const fork = parts && { ...parts.known, companion: await WebAssembly.compile(parts.companion) }
  return { id, module, first, again, long, fork }
}
/** The same without a turn of the event loop, for a Worker whose programs do not suspend. */
export function compileNow(id: number, source: Uint8Array<ArrayBuffer>, { synthesize, admit }: ToolsHere, checked = false): Compiled {
  const tools: Tools = id === NONE ? { admit } : { synthesize }
  const { bytes, first, again, long } = preparedHere(source, tools, checked)
  const module = new WebAssembly.Module(bytes)
  const parts = forkPartsOf(module, source, tools)
  return { id, module, first, again, long, fork: parts && { ...parts.known, companion: new WebAssembly.Module(parts.companion) } }
}
function forkPartsOf(module: WebAssembly.Module, source: Uint8Array<ArrayBuffer>, { synthesize }: Tools): { companion: Uint8Array<ArrayBuffer>; known: Omit<ForkParts, "companion"> } | undefined {
  if (!wantedBy(module).some(({ name }) => name === ContinuationAbi.imports.fork_reserve)) return undefined
  // The kernel calls functions of a program that forks, and believes what they answer.
  if (!synthesize) throw new WebAssembly.CompileError("a program that is not from the system image cannot fork")
  // To go on, a copy runs from the beginning and skips what is done. It would not skip this.
  if (WebAssembly.Module.exports(module).some(({ name }) => name === MAIN)) throw new WebAssembly.CompileError("a program with a start function cannot fork")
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
