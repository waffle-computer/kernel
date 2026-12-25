/**
 * What a program needs before it can run: prepared, and compiled. A second module, which its forked processes go on in,
 * follows when it first forks. The first and the third step always give the same result, so a build does them once, when
 * the programs are built. Only a program that somebody brings along is prepared here.
 *
 * Nobody vouches for such a program, which has the number `NONE`, whatever it says about itself. One that the page has a
 * receipt for has a number, see `late/vouched.ts`.
 */
import { ContinuationAbi } from "../../interrupt/continuation-abi.ts"
import { extractRewindMap } from "../../interrupt/rewind-map.ts"
import { type Admit, admitted } from "./admission/admitted.ts"
import { MAIN, type Prepared } from "./first-memory.ts"
import { memoryOutside, NONE } from "../core.ts"
import {
  isPacked,
  OtherVersion,
  type PackedFork,
  packedIn,
  packedOf,
  versionProblem,
} from "./packed.ts"
import { prepare, prepareCompanion } from "./prepare/prepare.ts"
import { type Compiled, type ForkParts, wantedBy } from "./program.ts"

export type Synthesize = (source: Uint8Array) => Uint8Array

/** For programs from outside. Each tool is loaded with the first program that needs it. */
export interface Admission {
  readonly admitter: () => Promise<Admit>
  /** The same in another Worker, which gets the bytes. */
  readonly away?:
    | ((
        source: Uint8Array<ArrayBuffer>,
        checked: boolean,
        signal?: AbortSignal,
      ) => Promise<Prepared>)
    | undefined
  /** Its memory is made before the instance, because a core in Wasm needs it too. */
  readonly outside?: boolean
}
/** Preparing so many bytes of code takes an engine about as long as a program's turn. */
const MOST_ADMITTED_HERE = 1 << 17
async function letIn(
  source: Uint8Array<ArrayBuffer>,
  { admitter, away }: Admission,
  checked: boolean,
  signal?: AbortSignal,
): Promise<Prepared> {
  return away && source.length > MOST_ADMITTED_HERE
    ? away(source, checked, signal)
    : admitted(source, await admitter(), checked)
}

export async function compile(
  id: number,
  source: Uint8Array<ArrayBuffer>,
  admission: Admission,
  checked = false,
  signal?: AbortSignal,
): Promise<Compiled> {
  const { outside } = admission
  if (id !== NONE && isPacked(source)) {
    checkVersion(source)
    const { bytes, memory } = shaped(source, outside)
    return { ...unpack(id, await WebAssembly.compile(bytes)), outside: memory }
  }
  const prepared =
    id === NONE ? await letIn(source, admission, checked, signal) : prepare(source, checked)
  const { bytes, memory } = shaped(prepared.bytes, outside)
  return {
    ...compiledFrom(id, await WebAssembly.compile(bytes), prepared, source),
    outside: memory,
  }
}
/** Throws for one that this kernel can't run. */
function checkVersion(source: Uint8Array): void {
  const packed = packedIn(source)
  const problem = versionProblem(packed)
  if (problem) throw new OtherVersion(`The program ${packed.id} ${problem}`)
}
const shaped = (bytes: Uint8Array<ArrayBuffer>, outside = false) =>
  outside ? memoryOutside(bytes) : { bytes, memory: undefined }
/** The same without a turn of the event loop. */
export function compileNow(
  id: number,
  source: Uint8Array<ArrayBuffer>,
  admit: Admit | undefined,
  checked = false,
  outside = false,
): Compiled {
  if (id !== NONE && isPacked(source)) {
    checkVersion(source)
    const { bytes, memory } = shaped(source, outside)
    return { ...unpack(id, new WebAssembly.Module(bytes)), outside: memory }
  }
  if (id === NONE && !admit) throw new Error("nothing here can check a program from outside")
  const prepared = id === NONE ? admitted(source, admit!, checked) : prepare(source, checked)
  const { bytes, memory } = shaped(prepared.bytes, outside)
  return {
    ...compiledFrom(id, new WebAssembly.Module(bytes), prepared, source),
    outside: memory,
  }
}
function compiledFrom(
  id: number,
  module: WebAssembly.Module,
  { first, again, shared, long, tables }: Prepared,
  source: Uint8Array<ArrayBuffer>,
): Compiled {
  const fork = forkPartsOf(module, source, id !== NONE)
  return { id, module, first, again, shared, long, tables, fork }
}
function unpack(id: number, module: WebAssembly.Module): Compiled {
  const { first, again, shared, long, fork } = packedOf(module)
  return {
    id,
    module,
    first: { ...first, bytes: new Uint8Array(0) },
    again,
    shared,
    long,
    tables: 0,
    fork: fork && partsOf(fork),
  }
}
/** The copies inside a program are one module. */
const partsOf = ({ copies, stackPointer, started, setMode }: PackedFork): ForkParts => ({
  files: Math.max(1, copies.length),
  stackPointer,
  started,
  setMode,
})
/** Undefined for a program that never forks. */
export function forkPartsOf(
  module: WebAssembly.Module,
  source: Uint8Array<ArrayBuffer>,
  isTrusted = true,
): ForkParts | undefined {
  if (!wantedBy(module).some(({ name }) => name === ContinuationAbi.imports.fork_reserve))
    return undefined
  // The kernel calls functions of a program that forks, and believes what they answer.
  if (!isTrusted)
    throw new WebAssembly.CompileError("a program that nobody vouches for cannot fork")
  // To go on, a copy runs from the beginning and skips what is done. It would not skip this.
  if (WebAssembly.Module.exports(module).some(({ name }) => name === MAIN))
    throw new WebAssembly.CompileError("a program with a start function cannot fork")
  const map = extractRewindMap(source)
  const { getGlobals, setGlobals } = map.accessors[0]!
  return {
    files: 1,
    stackPointer: getGlobals.indexOf(map.savedGlobals[0]!.index),
    started: getGlobals.indexOf(map.startedGlobal!),
    setMode: setGlobals.indexOf(map.modeGlobal!),
  }
}
/** The bytes of the second module, for `bash` a tenth of a second of work. */
export const companionOf = (source: Uint8Array, synthesize: Synthesize): Uint8Array<ArrayBuffer> =>
  prepareCompanion(synthesize(source))
