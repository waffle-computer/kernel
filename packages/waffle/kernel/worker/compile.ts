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
import { NONE } from "../tables/layout.ts"
import {
  memoryIn,
  packedIn,
  PackedError,
  type PackedFork,
  packedOf,
  versionProblem,
} from "./packed.ts"
import { isPacked } from "./prepare/packed-end.ts"
import { exposeRegisters } from "./prepare/registers.ts"
import { Module } from "./prepare/wasm-module.ts"
import { joined } from "./wasm-code.ts"
import { prepare, prepareCompanion } from "./prepare/prepare.ts"
import type { Compiled, ForkParts } from "./program.ts"
import { isRetiredImport, wantedBy } from "../abi/wanted.ts"

/** A refusal by the kernel that another compile of these bytes cannot change. */
export const isProgramRefusal = (error: unknown): boolean =>
  isRetiredImport(error) || error instanceof PackedError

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

/** Feed section views directly to the engine. A download supplies the rest after its prefix. */
export function compilePieces(
  pieces: Uint8Array[],
  read?: () => Promise<Uint8Array | undefined>,
): Promise<WebAssembly.Module> {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const bytes of pieces) controller.enqueue(bytes)
      pieces.length = 0
    },
    async pull(controller) {
      const bytes = await read?.()
      if (!bytes) return controller.close()
      controller.enqueue(bytes)
    },
  })
  const headers = { "Content-Type": "application/wasm" }
  return WebAssembly.compileStreaming(new Response(body, { headers }))
}

function packedSections(source: Uint8Array<ArrayBuffer>) {
  const packed = packedIn(source)
  if (!packed.shared || packed.fork || !packed.again) return undefined
  const module = new Module(source)
  const registers = exposeRegisters(module)
  if (registers === undefined) return undefined
  return { registers, pieces: module.pieces }
}

export async function compile(
  id: number,
  source: Uint8Array<ArrayBuffer>,
  admission: Admission,
  checked = false,
  signal?: AbortSignal,
): Promise<Compiled> {
  if (id !== NONE && isPacked(source)) {
    const parts = packedSections(source)
    const module = parts?.registers
      ? await compilePieces(parts.pieces)
      : await WebAssembly.compile(source)
    return unpack(id, module, source, parts?.registers)
  }
  if (id !== NONE) return compilePrepared(source, id, checked)
  const prepared = await letIn(source, admission, checked, signal)
  return compiledFrom(id, await WebAssembly.compile(prepared.bytes), prepared, source)
}
/** The same without a turn of the event loop. */
export function compileNow(
  id: number,
  source: Uint8Array<ArrayBuffer>,
  admit: Admit | undefined,
  checked = false,
): Compiled {
  if (id !== NONE && isPacked(source)) {
    const parts = packedSections(source)
    // The synchronous constructor needs contiguous bytes. No prepared buffer exists on this path.
    const bytes = parts?.registers ? joined(parts.pieces) : source
    return unpack(id, new WebAssembly.Module(bytes), source, parts?.registers)
  }
  if (id === NONE && !admit) throw new Error("nothing here can check a program from outside")
  const prepared = id === NONE ? admitted(source, admit!, checked) : prepare(source, checked)
  return compiledFrom(id, new WebAssembly.Module(prepared.bytes), prepared, source)
}
function compiledFrom(
  id: number,
  module: WebAssembly.Module,
  { first, outside, again, shared, long, tables, registers }: Prepared,
  source: Uint8Array<ArrayBuffer>,
): Compiled {
  const fork = forkPartsOf(module, source, id !== NONE)
  return { id, module, first, outside, again, shared, long, tables, fork, registers }
}
/** Wafflify output with a receipt but without the packer's changes. */
export async function compilePrepared(
  source: Uint8Array<ArrayBuffer>,
  id = NONE,
  checked = false,
): Promise<Compiled> {
  const prepared = prepare(source, checked)
  return compiledFrom(id, await WebAssembly.compile(prepared.bytes), prepared, source)
}
export function unpack(
  id: number,
  module: WebAssembly.Module,
  source: Uint8Array,
  registers: number | undefined,
): Compiled {
  const packed = packedOf(module)
  const problem = versionProblem(packed)
  if (problem) throw new PackedError(`The program ${packed.id} ${problem}`)
  const { first, again, shared, long, fork } = packed
  return {
    id,
    module,
    first: { ...first, bytes: new Uint8Array(0) },
    outside: memoryIn(source, packed),
    again,
    shared,
    long,
    tables: 0,
    registers,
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
