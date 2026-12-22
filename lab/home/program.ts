import { type GuestImport, makeImports } from "../abi/imports.ts"
import { Jspi, NO_DEADLINE, type Placement, type Seat } from "../abi/placement.ts"
import { type Calls } from "../abi/calls.ts"
import { Guest } from "../abi/wire.ts"
import { ContinuationAbi } from "../../packages/waffle/interrupt/continuation-abi.ts"
import { extractRewindMap, lazyOrdinalsOf } from "../../packages/waffle/interrupt/rewind-map.ts"
import type { Proc, Queue } from "./proc.ts"

const abi = ContinuationAbi.exports
const COMPANION = ContinuationAbi.companion
export const Mode = ContinuationAbi.modes
const RED_ZONE = 128
export const PAGE = 65536

export interface Exports {
  readonly memory: WebAssembly.Memory
  readonly _start: () => void
  readonly __waffle_signal_dispatch?: () => number
  readonly __wafflify_state?: () => number
  readonly __wafflify_arena?: () => number
  readonly __wafflify_rewind?: (arena: number) => void
  readonly __wafflify_get_i32?: (slot: number) => number
  readonly __wafflify_set_i32?: (value: number, slot: number) => void
  readonly __wafflify_copies?: WebAssembly.Table
}

/** What a fork needs beside the program itself. */
interface ForkParts {
  readonly companion: WebAssembly.Module
  readonly ordinals: readonly number[]
  /** Slots of the `__wafflify_get_i32` and `__wafflify_set_i32` accessors. */
  readonly stackPointer: number
  readonly started: number
  readonly setMode: number
}

/** One set of imports. It serves one image after the other, so it is made once per concurrent image. */
export interface Place {
  readonly seat: Seat<Proc>
  readonly guest: Guest
  readonly imports: WebAssembly.Imports
}

/** A compiled program. */
export class Program {
  module: WebAssembly.Module | undefined
  wanted: readonly GuestImport[] = []
  fork: ForkParts | undefined
  failed = false
  readonly spare: Place[] = []
  constructor(readonly name: string, readonly ready: Queue) {}
}

/** The bytes of a process that lent its instance to a child. */
export interface Snapshot {
  readonly proc: Proc
  /** Linear memory from `from` to `pages`. Memory under the stack pointer is dead. */
  readonly bytes: Uint8Array
  readonly from: number
  readonly length: number
  readonly pages: number
  readonly arena: number
}

/** A running instance. */
export interface Image {
  readonly program: Program
  readonly place: Place
  readonly exports: Exports
  readonly start: () => Promise<number>
  /** Processes that wait for the current one to give the instance back, the nearest last. */
  lenders: Snapshot[]
  forkable: boolean
}

export type Synthesize = (source: Uint8Array) => Uint8Array

export async function compile(program: Program, bytes: Uint8Array, synthesize: () => Promise<Synthesize>): Promise<void> {
  const source = bytes as Uint8Array<ArrayBuffer>
  const module = await WebAssembly.compile(source)
  program.wanted = WebAssembly.Module.imports(module).map(({ module: space, name }) => ({ module: space, name }))
  await compileForkParts(program, source, synthesize)
  program.module = module
}
async function compileForkParts(program: Program, source: Uint8Array<ArrayBuffer>, synthesize: () => Promise<Synthesize>): Promise<void> {
  if (!program.wanted.some(({ name }) => name === ContinuationAbi.imports.fork_reserve)) return
  const map = extractRewindMap(source)
  const ordinals = lazyOrdinalsOf(map)
  const companion = await WebAssembly.compile((await synthesize())(source) as Uint8Array<ArrayBuffer>)
  const { getGlobals, setGlobals } = map.accessors[0]!
  program.fork = {
    companion,
    ordinals,
    stackPointer: getGlobals.indexOf(map.savedGlobals[0]!.index),
    started: getGlobals.indexOf(map.startedGlobal!),
    setMode: setGlobals.indexOf(map.modeGlobal!),
  }
}

export function makePlace(program: Program, calls: Calls<Proc>, placement: Placement<Proc>): Place {
  const seat: Seat<Proc> = { proc: undefined as unknown as Proc, dispatch: undefined, progress: 0, deadline: NO_DEADLINE, first: 0 }
  const guest = new Guest()
  return { seat, guest, imports: makeImports(program.wanted, seat, guest, calls, placement) }
}

export function instantiate(program: Program, place: Place): Image {
  const instance = new WebAssembly.Instance(program.module!, place.imports)
  const exports = instance.exports as unknown as Exports
  place.guest.bind(exports.memory)
  return { program, place, exports, start: Jspi.promising(exports._start), lenders: [], forkable: false }
}

/** Fork copies of a program's functions live in a second module, made only when it first forks. */
export function makeForkable(image: Image): void {
  if (image.forkable) return
  const { companion, ordinals } = image.program.fork!
  const main = image.exports as unknown as Record<string, WebAssembly.ImportValue>
  const own: Record<string, WebAssembly.ImportValue> = {}
  for (const name in main) if (name.startsWith(COMPANION.reserved_export_prefix)) own[name] = main[name]!
  const copies = new WebAssembly.Instance(companion, {
    env: { memory: image.exports.memory },
    runtime_proc: { __waffle_fatal: (image.place.imports.runtime_proc as Record<string, WebAssembly.ImportValue>).__waffle_fatal! },
    [COMPANION.main_module]: own,
  }).exports
  const table = image.exports.__wafflify_copies!
  for (const ordinal of ordinals) table.set(ordinal, copies[`${COMPANION.copy_export_prefix}${ordinal}`])
  image.forkable = true
}

const spareBytes: Uint8Array[] = []
function room(length: number): Uint8Array {
  const spare = spareBytes.pop()
  return spare && spare.length >= length ? spare : new Uint8Array(Math.ceil(length / PAGE) * PAGE + PAGE)
}
export function forget(snapshot: Snapshot): void {
  if (spareBytes.length < 4) spareBytes.push(snapshot.bytes)
}

/** The kernel calls these exports outside the program's own stack, where a loop check cannot wait. */
export const host = { calling: false }
function direct<T>(call: () => T): T {
  host.calling = true
  try {
    return call()
  } finally {
    host.calling = false
  }
}
export const isCaptured = ({ exports }: Image): boolean => direct(() => exports.__wafflify_state?.() === Mode.CAPTURED)
export const rewind = ({ exports }: Image, arena: number): void => direct(() => exports.__wafflify_rewind!(arena))

/** Save the memory of a captured program. */
export const save = (image: Image, proc: Proc): Snapshot => direct(() => copyOut(image, proc))
function copyOut(image: Image, proc: Proc): Snapshot {
  const { exports } = image
  const memory = image.place.guest.bytes
  const sp = exports.__wafflify_get_i32!(image.program.fork!.stackPointer) >>> 0
  const from = Math.max(0, sp - RED_ZONE)
  const length = memory.length - from
  const bytes = room(length)
  bytes.set(memory.subarray(from))
  return { proc, bytes, from, length, pages: memory.length / PAGE, arena: exports.__wafflify_arena!() }
}

/** Put a saved program into `image` and make it ready to go on where it was captured. */
export const restore = (image: Image, snapshot: Snapshot): void => direct(() => copyIn(image, snapshot))
function copyIn(image: Image, snapshot: Snapshot): void {
  const { exports, place, program } = image
  const missing = snapshot.pages - place.guest.bytes.length / PAGE
  if (missing > 0) exports.memory.grow(missing)
  place.guest.bytes.set(snapshot.bytes.subarray(0, snapshot.length), snapshot.from)
  // An instance that has run says NORMAL, and rewinds only when it says that it was captured.
  const { started, setMode } = program.fork!
  if (exports.__wafflify_get_i32!(started) !== 0) exports.__wafflify_set_i32!(Mode.CAPTURED, setMode)
  exports.__wafflify_rewind!(snapshot.arena)
}
