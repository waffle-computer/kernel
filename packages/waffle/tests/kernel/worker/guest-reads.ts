/**
 * Which bytes of its memory a real call reads, and how often. Another thread of the program may change them between two reads, so
 * a call reads each byte of an argument once, see `Guest`.
 *
 * Most calls are Wasm beside the program, and JavaScript never sees what that loads. So the module that the kernel has built gets a
 * call to the test behind each of its loads and around each copy that it asks JavaScript for. Nothing else in it changes. What the
 * host reads through `Guest` is noted by `ChangingGuest`. All of it goes to one list.
 *
 * Nobody sees how often `RustCore.copies` reads what it was asked for, and what the host reads through `words` and `all` of `Guest`.
 * `LaneReads` says what is missing for programs behind lanes.
 */
import { BLOCK } from "../../../kernel/abi/calls.ts"
import { BRIDGE_SECTION } from "../../../kernel/abi/module-shape.ts"
import {
  causeOf,
  clearSeat,
  newSeat,
  parkPlacement,
  promisedWaits,
  type Seat,
} from "../../../kernel/abi/placement.ts"
import { ENOSYS, writeByteString } from "../../../kernel/abi/wire.ts"
import { type Imports, offeredBy, type RustCore } from "../../../kernel/core/core.ts"
import { LaneCore, type LaneImport } from "../../../kernel/core/lane-core.ts"
import { laneRoomOf } from "../../../kernel/core/tables.ts"
import { WINDOW_BYTES } from "../../../kernel/lane/layout.ts"
import { WindowGuest } from "../../../kernel/lane/window-guest.ts"
import { guests, makePlace, type Place } from "../../../kernel/worker/program.ts"
import type { Task } from "../../../kernel/worker/task/task.ts"
import { FileImports } from "../../../kernel/shared-memory/files/imports.ts"
import { publishFor } from "../../../kernel/shared-memory/files/publish.ts"
import { workerFiles } from "../../../kernel/shared-memory/files/worker.ts"
import { fail, Reader, Writer } from "../../../interrupt/binary.ts"
import { Cursor, instruction, skipLocals } from "../../../memory/code.ts"
import {
  WASM_FUNC_TYPE,
  WasmAtomic,
  WasmImportKind,
  WasmMisc,
  WasmOp,
  WasmSection,
  WasmSimd,
  WasmValType,
} from "../../../memory/wasm-format.ts"
import { ChangingGuest, flip } from "../abi/changing.ts"
import { plainName } from "../core/files.ts"
import type { World } from "../world.ts"

// The module with a call to the test behind each load

/** Who has read. */
export const By = {
  /** The module beside the program, or the one for lanes. */
  MODULE: "module",
  /** A copy that the module asks JavaScript for. */
  COPY: "copy",
  /** The host, through `Guest`. */
  HOST: "host",
} as const
export type By = (typeof By)[keyof typeof By]
/** A place in the module that reads. */
export interface Site {
  readonly by: By
  readonly bytes: number
}
export interface Watched {
  readonly module: WebAssembly.Module
  readonly sites: readonly Site[]
  /** The functions that it imports, as `module.name`, by their numbers. */
  readonly calls: readonly string[]
}
/** What a module imports for the test. `kernel` is the one space that every host passes on as it is. */
const SPACE = "kernel"
const [READ, CALLED] = ["guest_read", "guest_called"]
const HEADER_BYTES = 8
/** Where the bytes come from is the first argument of these, and how many the last one. */
const COPIES: ReadonlySet<string> = new Set(["stage.fill", "stage.pour", "stage.lower"])
/** From `i32.load` on. */
const LOADED = [4, 8, 4, 8, 1, 1, 2, 2, 1, 1, 2, 2, 4, 4]
/** From `v128.load` on. The last of these is a store. */
const LOADED_VECTORS = [16, 8, 8, 8, 8, 8, 8, 1, 2, 4, 8]
/** From `i32.atomic.load` on. */
const LOADED_TOGETHER = [4, 8, 1, 2, 1, 2, 4]
/** Those of a fixed size have one of these numbers. */
const [WORD, LONG] = [4, 8]

/** How many bytes this instruction loads, or 0. What nobody would note is refused. */
function loadedBy(code: Uint8Array): number {
  const reader = new Reader(code)
  const op = reader.byte()
  if (op >= WasmOp.LoadFirst && op <= WasmOp.LoadLast) return LOADED[op - WasmOp.LoadFirst]!
  if (op === WasmOp.PrefixSimd) return loadedVector(reader.u32())
  if (op === WasmOp.PrefixAtomic) return loadedTogether(reader.u32())
  if (op === WasmOp.PrefixMisc && reader.u32() === WasmMisc.MemoryCopy)
    return fail("nobody notes what memory.copy reads")
  return 0
}
function loadedVector(op: number): number {
  if (op === WasmSimd.LoadZero32) return WORD
  if (op === WasmSimd.LoadZero64) return LONG
  if (op >= WasmSimd.LoadLaneFirst && op <= WasmSimd.LoadLaneLast)
    return fail("nobody notes what a load of one lane reads")
  return LOADED_VECTORS[op] ?? 0
}
function loadedTogether(op: number): number {
  if (op === WasmAtomic.Wait32 || op === WasmAtomic.Wait64 || op >= WasmAtomic.RmwFirst)
    return fail("nobody notes what this atomic instruction reads")
  return LOADED_TOGETHER[op - WasmAtomic.LoadFirst] ?? 0
}
/** What is added to the address of a load. */
function offsetOf(code: Uint8Array): number {
  const reader = new Reader(code)
  if (reader.byte() >= WasmOp.PrefixMisc) reader.u32()
  if (reader.u32() >= 0x40) fail("a load from another memory")
  return reader.u32()
}

/** Goes over a module once. It has neither tables nor a start, so only calls and exports name a function. */
class Watching {
  readonly sites: Site[] = []
  readonly calls: string[] = []
  private readonly parameters: number[] = []
  private readonly own: number[] = []
  private types = 0
  /** `isTwice` says which loads are made once more, to see that somebody notices. */
  constructor(private readonly isTwice: (site: number) => boolean) {}

  module(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
    const reader = new Reader(bytes)
    const out = new Writer(bytes.length * 2)
    out.bytes(reader.take(HEADER_BYTES))
    while (reader.position < bytes.length) {
      const id = reader.byte()
      const section = this.section(id, reader.take(reader.u32()))
      if (!section) continue
      out.byte(id)
      out.u32(section.length)
      out.bytes(section)
    }
    return out.finish()
  }
  private section(id: number, bytes: Uint8Array): Uint8Array | undefined {
    if (id === WasmSection.Type) return this.typeSection(bytes)
    if (id === WasmSection.Import) return this.importSection(bytes)
    if (id === WasmSection.Export) return this.exportSection(bytes)
    if (id === WasmSection.Code) return this.codeSection(bytes)
    if (id === WasmSection.Custom) return undefined
    if (id === WasmSection.Start || id === WasmSection.Element)
      return fail("a section that names functions")
    if (id !== WasmSection.Function) return bytes
    const reader = new Reader(bytes)
    for (let left = reader.u32(); left > 0; left--) this.own.push(reader.u32())
    return bytes
  }
  private typeSection(bytes: Uint8Array): Uint8Array {
    const reader = new Reader(bytes)
    this.types = reader.u32()
    const from = reader.position
    for (let left = this.types; left > 0; left--) {
      if (reader.byte() !== WASM_FUNC_TYPE) fail("a type that is no function's")
      const parameters = reader.u32()
      reader.take(parameters)
      reader.take(reader.u32())
      this.parameters.push(parameters)
    }
    const { I32 } = WasmValType
    const out = new Writer(bytes.length + 16)
    out.u32(this.types + 2)
    out.bytes(bytes.subarray(from))
    out.all(WASM_FUNC_TYPE, 3, I32, I32, I32, 0)
    out.all(WASM_FUNC_TYPE, 1, I32, 0)
    return out.finish()
  }
  private importSection(bytes: Uint8Array): Uint8Array {
    const reader = new Reader(bytes)
    const count = reader.u32()
    const from = reader.position
    for (let left = count; left > 0; left--) {
      const name = `${reader.name()}.${plainName(reader.name())}`
      const kind = reader.byte()
      if (kind === WasmImportKind.Function) this.calls.push(name)
      this.skipImport(reader, kind)
    }
    const out = new Writer(bytes.length + 64)
    out.u32(count + 2)
    out.bytes(bytes.subarray(from))
    for (const [index, name] of [READ, CALLED].entries()) {
      out.name(SPACE)
      out.name(name!)
      out.byte(WasmImportKind.Function)
      out.u32(this.types + index)
    }
    return out.finish()
  }
  private skipImport(reader: Reader, kind: number): void {
    if (kind === WasmImportKind.Function) return void reader.u32()
    if (kind === WasmImportKind.Global) return void reader.take(2)
    if (kind === WasmImportKind.Tag) return void (reader.byte() + reader.u32())
    if (kind !== WasmImportKind.Memory) fail("an import that nobody has allowed")
    const hasMost = (reader.byte() & 1) !== 0
    reader.u32()
    if (hasMost) reader.u32()
  }
  private exportSection(bytes: Uint8Array): Uint8Array {
    const reader = new Reader(bytes)
    const out = new Writer(bytes.length + 16)
    const count = reader.u32()
    out.u32(count)
    for (let left = count; left > 0; left--) {
      out.name(reader.name())
      const kind = reader.byte()
      const index = reader.u32()
      out.byte(kind)
      out.u32(kind === WasmImportKind.Function ? this.moved(index) : index)
    }
    return out.finish()
  }
  /** The two new imports come between those of the module and its own functions. */
  private moved(index: number): number {
    return index < this.calls.length ? index : index + 2
  }
  private codeSection(bytes: Uint8Array): Uint8Array {
    const reader = new Reader(bytes)
    const out = new Writer(bytes.length * 2)
    const count = reader.u32()
    out.u32(count)
    for (let index = 0; index < count; index++) {
      const body = this.body(reader.take(reader.u32()), this.parameters[this.own[index]!]!)
      out.u32(body.length)
      out.bytes(body)
    }
    return out.finish()
  }
  private body(bytes: Uint8Array, parameters: number): Uint8Array {
    const cursor = new Cursor(bytes, fail)
    skipLocals(cursor)
    const locals = new Reader(bytes.subarray(0, cursor.at))
    const groups = locals.u32()
    const from = locals.position
    let first = parameters
    for (let left = groups; left > 0; left--) {
      first += locals.u32()
      locals.byte()
    }
    locals.done()
    const out = new Writer(bytes.length * 2)
    out.u32(groups + 1)
    out.bytes(bytes.subarray(from, cursor.at))
    out.all(3, WasmValType.I32)
    while (cursor.at < bytes.length) {
      const at = cursor.at
      if (!instruction(cursor)) fail("a memory that grows")
      this.step(out, bytes.subarray(at, cursor.at), first)
    }
    return out.finish()
  }
  /** `first` is the number of the first of three variables that only this uses. */
  private step(out: Writer, code: Uint8Array, first: number): void {
    const op = code[0]!
    if (op === WasmOp.Call) return this.call(out, new Reader(code.subarray(1)).u32(), first)
    if (op === WasmOp.CallIndirect || op === WasmOp.ReturnCall || op === WasmOp.RefFunc)
      fail("a function that is named elsewhere")
    const bytes = loadedBy(code)
    if (bytes === 0) return out.bytes(code)
    const site = this.sites.push({ by: By.MODULE, bytes }) - 1
    const load = (): void => {
      out.byte(WasmOp.LocalTee)
      out.u32(first)
      out.bytes(code)
      this.note(out, site, first, offsetOf(code), () => {
        out.byte(WasmOp.I32Const)
        out.i32(bytes)
      })
    }
    load()
    if (!this.isTwice(site)) return
    out.all(WasmOp.Drop, WasmOp.LocalGet)
    out.u32(first)
    load()
  }
  private note(
    out: Writer,
    site: number,
    address: number,
    offset: number,
    pushBytes: () => void,
  ): void {
    out.byte(WasmOp.LocalGet)
    out.u32(address)
    out.byte(WasmOp.I32Const)
    out.i32(offset | 0)
    out.byte(WasmOp.I32Add)
    pushBytes()
    out.byte(WasmOp.I32Const)
    out.i32(site)
    out.byte(WasmOp.Call)
    out.u32(this.calls.length)
  }
  private call(out: Writer, index: number, first: number): void {
    const name = this.calls[index]
    if (name === undefined) return this.plainCall(out, index)
    out.byte(WasmOp.I32Const)
    out.i32(index)
    out.byte(WasmOp.Call)
    out.u32(this.calls.length + 1)
    if (!COPIES.has(name)) return this.plainCall(out, index)
    const [address, bytes, other] = [first, first + 1, first + 2]
    const hasOther = name !== "stage.pour"
    out.byte(WasmOp.LocalSet)
    out.u32(bytes)
    if (hasOther) {
      out.byte(WasmOp.LocalSet)
      out.u32(other)
    }
    out.byte(WasmOp.LocalTee)
    out.u32(address)
    for (const local of hasOther ? [other, bytes] : [bytes]) {
      out.byte(WasmOp.LocalGet)
      out.u32(local)
    }
    this.plainCall(out, index)
    const site = this.sites.push({ by: By.COPY, bytes: 0 }) - 1
    this.note(out, site, address, 0, () => {
      out.byte(WasmOp.LocalGet)
      out.u32(bytes)
    })
  }
  private plainCall(out: Writer, index: number): void {
    out.byte(WasmOp.Call)
    out.u32(this.moved(index))
  }
}
/** `isTwice` plants a second read at the sites that it names. */
export function watchLoads(
  bytes: Uint8Array,
  isTwice: (site: number) => boolean = () => false,
): Watched {
  const watching = new Watching(isTwice)
  const module = new WebAssembly.Module(watching.module(bytes))
  return { module, sites: watching.sites, calls: watching.calls }
}
const known = new WeakMap<WebAssembly.Module, Watched>()
/** Made once for each core, unless something is planted in it. */
function watchedBeside(core: RustCore, isTwice?: Options["isTwice"]): Watched {
  if (isTwice) return watchLoads(bridgeOf(core), isTwice)
  const { kernel } = core.modules
  const watched = known.get(kernel) ?? watchLoads(bridgeOf(core))
  known.set(kernel, watched)
  return watched
}
/** The module beside programs with threads. `kernel/core/load.ts` says what is in front of it. */
export function bridgeOf({ modules: { kernel } }: Pick<RustCore, "modules">): Uint8Array {
  const [section] = WebAssembly.Module.customSections(kernel, BRIDGE_SECTION)
  if (!section) throw new Error("the core has no module for programs in it")
  return new Uint8Array(section, 2)
}

// What was read

export interface Read {
  readonly at: number
  readonly bytes: number
  readonly by: By
  /** Its place in the module, unless the host has read. */
  readonly site?: number
  /** How often the call had waited by then. */
  readonly waits: number
}
export enum Role {
  INPUT = "input",
  /** What the call moves, such as the bytes of a write. */
  PAYLOAD = "payload",
  OUTPUT = "output",
}
/** Bytes that a test gives to a call under one name. */
export interface Part {
  readonly name: string
  readonly role: Role
  readonly at: number
  readonly bytes: number
  /** How often the call may read it before it waits. More than once only for a list, see `Arguments.list`. */
  readonly looks: number
  /** The bytes that mean something, from the start of the part. A record may have holes, and a call need not read those. */
  readonly fields: readonly Field[]
}
export type Field = readonly [at: number, bytes: number]
export interface Repeated {
  /** The argument, or `elsewhere`. */
  readonly part: string
  readonly at: number
  readonly times: number
  readonly by: readonly By[]
}
const covers = ({ at, bytes }: Pick<Part, "at" | "bytes">, byte: number): boolean =>
  byte >= at && byte < at + bytes

/** All addresses that the call has to read. */
const meantIn = ({ at, fields }: Part): readonly number[] =>
  fields.flatMap(([from, bytes]) => Array.from({ length: bytes }, (_, i) => at + from + i))
const looksAt = (parts: readonly Part[]): number => parts.reduce((sum, { looks }) => sum + looks, 0)

/** One call, with all that it has read. */
export class Outcome {
  constructor(
    readonly name: string,
    /** `BLOCK` when it would wait and nobody has let it go on. */
    readonly answer: number,
    readonly reads: readonly Read[],
    /** What the module has called, in this order, as `kernel.stat`. A name in `slow` stands for the host's own import. */
    readonly reached: readonly string[],
    private readonly parts: readonly Part[],
  ) {}
  private times(reads: readonly Read[]): Map<number, By[]> {
    const times = new Map<number, By[]>()
    for (const { at, bytes, by } of reads)
      for (let byte = at; byte < at + bytes; byte++) {
        const known = times.get(byte)
        if (known) known.push(by)
        else times.set(byte, [by])
      }
    return times
  }
  /**
   * Bytes that the call has read more often than it was given them: two arguments at one place may both be read. After a wait a call reads
   * its arguments again, because it is made again, and `readAgain` has those.
   */
  get repeated(): readonly Repeated[] {
    const waits = new Set(this.reads.map((read) => read.waits))
    return Array.from(waits).flatMap((wait) =>
      Array.from(this.times(this.reads.filter((read) => read.waits === wait))).flatMap(
        ([at, by]) => {
          const parts = this.parts.filter((part) => covers(part, at))
          if (by.length <= Math.max(1, looksAt(parts))) return []
          const names = new Set(parts.map(({ name }) => name))
          const part = Array.from(names).join(" and ") || "elsewhere"
          return [{ part, at, times: by.length, by }]
        },
      ),
    )
  }
  /** The arguments that were read before a wait and after it. */
  get readAgain(): readonly string[] {
    return this.namesOf(({ at, bytes }) => {
      const waits = this.reads.filter((read) => read.at < at + bytes && at < read.at + read.bytes)
      return new Set(waits.map((read) => read.waits)).size > 1
    })
  }
  /** What the call was given to read, and has not read to its end. Of these `repeated` says nothing. */
  get unread(): readonly string[] {
    const read = this.times(this.reads)
    return this.namesOf(
      (part) => part.role !== Role.OUTPUT && meantIn(part).some((byte) => !read.has(byte)),
    )
  }
  /** Places for an answer that were read all the same. */
  get readOutputs(): readonly string[] {
    const read = Array.from(this.times(this.reads).keys())
    return this.namesOf((part) => part.role === Role.OUTPUT && read.some((at) => covers(part, at)))
  }
  private namesOf(isMeant: (part: Part) => boolean): readonly string[] {
    return Array.from(new Set(this.parts.filter(isMeant).map(({ name }) => name)))
  }
  /** Who has read this argument. */
  readersOf(name: string): readonly By[] {
    const part = this.parts.find((one) => one.name === name)
    if (!part) throw new Error(`no argument is called ${name}`)
    const reads = this.reads.filter(
      ({ at, bytes }) => at < part.at + part.bytes && part.at < at + bytes,
    )
    return Array.from(new Set(reads.map(({ by }) => by)))
  }
  /** Throws unless all that was given was read, and once. So no call passes because nobody has seen it read. */
  expectOnce(): this {
    const { name, repeated, unread } = this
    if (repeated.length > 0)
      throw new Error(`${name} reads twice: ${JSON.stringify(repeated.slice(0, 4))}`)
    if (unread.length > 0) throw new Error(`${name} was not seen to read ${unread.join()}`)
    return this
  }
}

/** Notes what one call does. */
class Log {
  reads: Read[] = []
  reached: string[] = []
  waits = 0
  begin(): void {
    this.reads = []
    this.reached = []
    this.waits = 0
  }
}
/** Arguments, each at a place of its own. */
const APART = 64
/** `REGISTERS` in the module beside the program. */
const IN_REGISTERS = 64
const LOOKS_AT_LIST = 2
/** No call here answers with this byte alone. */
const MARK = 0x5a
export const isUntouched = (told: Uint8Array): boolean => told.every((byte) => byte === MARK)
export class Arguments {
  private readonly parts: Part[] = []
  private top = APART
  constructor(readonly bytes: Uint8Array) {}
  /** The same bytes under another name, for a call that gets one place twice. */
  again(name: string, as: string): number {
    const part = this.parts.find((one) => one.name === as)
    if (!part) throw new Error(`no argument is called ${as}`)
    this.parts.push({ ...part, name })
    return part.at
  }
  /** Room for so many bytes. It never begins at 0, which stands for no argument. */
  room(name: string, bytes: number, role: Role, looks = 1, fields?: readonly Field[]): number {
    const at = this.top
    this.top = Math.ceil((at + bytes) / APART + 1) * APART
    if (this.top > this.bytes.length) throw new Error("no room for more arguments")
    this.parts.push({ name, role, at, bytes, looks, fields: fields ?? [[0, bytes]] })
    return at
  }
  input(name: string, bytes: Uint8Array, role: Role = Role.INPUT): number {
    const at = this.room(name, bytes.length, role)
    this.bytes.set(bytes, at)
    return at
  }
  payload(name: string, bytes: Uint8Array): number {
    return this.input(name, bytes, Role.PAYLOAD)
  }
  output(name: string, bytes: number): number {
    return this.room(name, bytes, Role.OUTPUT)
  }
  /** A record of which only the `fields` mean something. */
  record(name: string, bytes: Uint8Array, ...fields: readonly Field[]): number {
    const at = this.room(name, bytes.length, Role.INPUT, 1, fields)
    this.bytes.set(bytes, at)
    return at
  }
  /** A path. A call may read 64 bytes from its start whatever its length, so those are all its own. */
  text(name: string, text: string): [at: number, bytes: number] {
    const bytes = new Uint8Array(text.length)
    writeByteString(text, bytes, 0)
    const { length } = bytes
    const at = this.room(name, Math.max(length, IN_REGISTERS), Role.INPUT, 1, [[0, length]])
    this.bytes.set(bytes, at)
    return [at, length]
  }
  words(name: string, ...values: readonly number[]): number {
    return this.input(name, new Uint8Array(Uint32Array.from(values).buffer))
  }
  longs(name: string, ...values: readonly bigint[]): number {
    return this.input(name, new Uint8Array(BigInt64Array.from(values).buffer))
  }
  /**
   * The addresses and lengths for a read or a write in pieces. A call goes over all of them for the sum, and reads each piece once
   * more when it gets there. It checks both times, so a list that has changed between the two ends the call early.
   */
  list(name: string, ...pieces: readonly (readonly [at: number, bytes: number])[]): number {
    const words = Uint32Array.from(pieces.flat())
    const at = this.room(name, words.byteLength, Role.INPUT, LOOKS_AT_LIST)
    this.bytes.set(new Uint8Array(words.buffer), at)
    return at
  }
  /** Puts the same byte everywhere in these places for an answer, so that what a call leaves there can be told from nothing. */
  mark(parts: readonly Part[]): void {
    for (const { role, at, bytes } of parts)
      if (role === Role.OUTPUT) this.bytes.fill(MARK, at, at + bytes)
  }
  /** What is there now. */
  told({ at, bytes }: Part): Uint8Array {
    return this.bytes.slice(at, at + bytes)
  }
  /** The first word of an answer. */
  word(at: number): number {
    return new DataView(this.bytes.buffer, this.bytes.byteOffset).getInt32(at, true)
  }
  /** Those that these arguments lead to, also over a list of pieces that `through` names. */
  leadTo(args: Args, through: readonly number[]): readonly Part[] {
    const wanted = new Set(args.map(Number).concat(through))
    return this.parts.filter(({ at }) => wanted.has(at))
  }
}

// Programs with a memory of their own

export type Args = readonly (number | bigint)[]
type Call = (...args: Args) => number
/** What a test hands to a call, and where the pieces of a list lead that is among it. */
export interface Given {
  readonly args: Args
  readonly through?: readonly number[]
}
interface How {
  /** Where the pieces of a list lead. */
  readonly through?: readonly number[]
}
const PAGES = 2
class Asleep extends Error {}
/** The core with something else in what its modules import. The one that everybody else uses stays as it is. */
function coreWith(
  core: RustCore,
  log: Log,
  watched: Watched,
  more: PropertyDescriptorMap,
  read: Noted,
  called = (name: string): void => void log.reached.push(name),
): RustCore {
  const kernel = {
    ...core.kernel,
    [READ!]: read,
    [CALLED!]: (index: number) => called(watched.calls[index]!),
  }
  return Object.create(core, { kernel: { value: kernel }, ...more }) as RustCore
}
type Noted = (at: number, bytes: number, site: number) => void
export interface Options {
  /** A second thread changes whatever was read, as soon as that has happened. Without it the memory stays as it is. */
  readonly changes?: boolean
  readonly isTwice?: (site: number) => boolean
}
/** A program with threads in the Worker of `world`. It has every import that it asks for, just as `makePlace` puts them together. */
export class GuestReads {
  readonly memory = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true })
  readonly args = new Arguments(new Uint8Array(this.memory.buffer))
  readonly watched: Watched
  /** What happens when the call would sleep. It goes on after that, and looks again. */
  onWait: (() => void) | undefined
  private readonly log = new Log()
  private readonly place: Place
  private readonly inModule: ReadonlySet<string>
  private readonly isChanged: boolean
  constructor(
    readonly world: World,
    names: readonly string[],
    { changes = true, isTwice }: Options = {},
  ) {
    const { core } = world.binding
    if (!core) throw new Error("TypeScript has no module beside its programs")
    const { calls } = world
    this.watched = watchedBeside(core, isTwice)
    const { module } = this.watched
    const read: Noted = (at, bytes, site) =>
      this.read(at >>> 0, bytes, this.watched.sites[site]!.by, site)
    const own = coreWith(
      core,
      this.log,
      this.watched,
      { modules: { value: { ...core.modules, bridge: module, sharedBridge: module } } },
      read,
    )
    this.isChanged = changes
    const wanted = names.map((name) => {
      const dot = name.indexOf(".")
      return { module: name.slice(0, dot), name: name.slice(dot + 1) }
    })
    const placement = parkPlacement<Task>(calls, () => this.wait())
    this.place = this.withGuest(() => makePlace({ wanted }, calls, placement, own, this.memory))
    this.place.guest.bind(this.memory)
    this.place.seat.proc = world.seat.proc
    this.inModule = new Set(WebAssembly.Module.exports(module).map(({ name }) => name))
  }
  private withGuest(make: () => Place): Place {
    const { make: before } = guests
    guests.make = () => new ChangingGuest((_, at, bytes) => this.read(at, bytes, By.HOST))
    try {
      return make()
    } finally {
      guests.make = before
    }
  }
  private read(at: number, bytes: number, by: By, site?: number): void {
    if (bytes === 0) return
    const { log } = this
    log.reads.push({ at, bytes, by, waits: log.waits, ...(site !== undefined && { site }) })
    if (this.isChanged) flip(this.args.bytes, at, bytes)
  }
  private wait(): void {
    const { onWait, log } = this
    if (!onWait) throw new Asleep()
    log.waits++
    onWait()
  }
  /** Whether the module beside the program offers this call. The host makes the others. */
  isInModule(name: string): boolean {
    return this.inModule.has(name)
  }
  get seat(): Seat<Task> {
    return this.place.seat
  }
  /** Makes a call and says what it has read, whatever that was. */
  look(name: string, args: Args, { through = [] }: How = {}): Outcome {
    const { log } = this
    const [module, field] = name.split(".") as [string, string]
    const call = this.place.imports[module]?.[field] as unknown as Call | undefined
    if (!call) throw new Error(`the program does not import ${name}`)
    this.place.beside!.enter(this.seat.proc.slot)
    log.begin()
    const answer = this.answer(() => call(...args))
    return new Outcome(name, answer, log.reads, log.reached, this.args.leadTo(args, through))
  }
  private answer(make: () => number): number {
    const { seat } = this
    try {
      const answer: unknown = make()
      if (typeof answer !== "number") throw new Error(`a call answers ${String(answer)}`)
      return answer | 0
    } catch (error) {
      const cause = causeOf(seat, error)
      clearSeat(seat)
      for (const note of seat.notes) note.forget()
      if (cause instanceof Asleep) return BLOCK
      throw cause
    }
  }
  /** Makes a call that has to read all that it gets, once. */
  call(name: string, args: Args, how?: How): Outcome {
    return this.look(name, args, how).expectOnce()
  }
}

// Programs behind lanes

/** With these the module says that it has to wait. */
const WAITS: ReadonlySet<string> = new Set([
  "host.wait",
  "host.wait_once",
  "host.wait_on",
  "host.file_wait",
])
const NEVER = new Promise<void>(() => {})
/** One call of a program behind a lane. */
export interface LaneOutcome {
  /**
   * What leaves the program's window, which its other threads can change. Only the copies that the module asks for are seen. `LaneCore`
   * makes its own arrays of the window, and nothing says how often it reads what goes into the room before each try. So all of
   * that is in `unread`.
   */
  readonly window: Outcome
  /** What the module reads in the room. No program can write there, so a second read finds what the first one has found. */
  readonly room: Outcome
}
/** A program behind a lane, and the Worker that answers it. */
export class LaneReads {
  readonly args: Arguments
  readonly watched: Watched
  private readonly log = new Log()
  private readonly imports: Imports = {}
  private later: Promise<number> | undefined
  constructor(
    { binding, calls, seat }: World,
    /** `LANES_FILE`, as the kernel has built it. */
    bytes: Uint8Array,
    isTwice?: Options["isTwice"],
  ) {
    const { core } = binding
    if (!core) throw new Error("TypeScript has no module for lanes")
    this.watched = watchLoads(bytes, isTwice)
    const { module, sites } = this.watched
    const room = laneRoomOf(core.around.at, core.modules.workers)
    const read: Noted = (at, bytes, site) => {
      const { by } = sites[site]!
      const from = by === By.MODULE ? (at >>> 0) - room : at >>> 0
      if (bytes > 0) this.log.reads.push({ at: from, bytes, by, site, waits: this.log.waits })
    }
    const lanes = new LaneCore(
      coreWith(core, this.log, this.watched, {}, read, (name) => this.called(name)),
      module,
      calls,
      promisedWaits<Task>(calls, () => NEVER),
      { note: (answer) => this.note(answer), take: () => this.take() },
      new FileImports(workerFiles(core, publishFor(core))),
    )
    for (const { module: space, name } of offeredBy(module))
      (this.imports[space] ??= {})[name] = (() => -ENOSYS) as WebAssembly.ImportValue
    const window = new SharedArrayBuffer(WINDOW_BYTES)
    this.args = new Arguments(new Uint8Array(window))
    lanes.join(this.imports, newSeat(seat.proc), new WindowGuest(window))
  }
  /** When a call has to wait, it is made once more on a stack that can wait, and puts everything into the room again. */
  private called(name: string): void {
    this.log.reached.push(name)
    if (WAITS.has(name)) this.log.waits++
  }
  private note(answer: Promise<number>): number {
    this.later = answer
    return BLOCK
  }
  private take(): Promise<number> | undefined {
    const { later } = this
    this.later = undefined
    return later
  }
  /** What the call came to, or `BLOCK` when it would sleep. A long call has a stack that can wait, so its answer comes later anyway. */
  private settled(answer: number): number | Promise<number> {
    const later = this.take()
    return later && this.log.waits === 0 ? later : answer
  }
  /** Whether the module for lanes offers this call. The others go to the Worker by themselves. */
  isInModule(name: string): boolean {
    const dot = name.indexOf(".")
    return this.imports[name.slice(0, dot)]?.[name.slice(dot + 1)] !== undefined
  }
  async look(name: string, args: Args, { through = [] }: How = {}): Promise<LaneOutcome> {
    const { log } = this
    const dot = name.indexOf(".")
    const call = this.imports[name.slice(0, dot)]?.[name.slice(dot + 1)] as unknown as LaneImport
    log.begin()
    const answer = await this.settled(call(...args))
    const parts = this.args.leadTo(args, through)
    const seenBy = (by: By): Outcome =>
      new Outcome(
        name,
        answer,
        log.reads.filter((read) => read.by === by),
        log.reached,
        parts,
      )
    return { window: seenBy(By.COPY), room: seenBy(By.MODULE) }
  }
}
