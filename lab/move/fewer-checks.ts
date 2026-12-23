/**
 * Leaves the loop checks of a released program, and takes out checks at the beginning of functions, but leaves
 * one on every cycle of calls. A program without loops and without such cycles ends by itself.
 *
 * In production Wafflify would not write those checks. Function numbers, globals and places of forks stay as they are.
 */
import { extractRewindMap } from "../../packages/waffle/interrupt/rewind-map.ts"
import { Cursor, i32, Kind, Op, type Part, Section, sections, skipType, u32, VOID, walk } from "../combined/wasm-code.ts"

const FATAL = "__waffle_fatal"
const INTERVAL = 4096
const FUNCTION_TYPE = 0x60
const REF_FUNC = 0xd2
const CALLS: ReadonlySet<number> = new Set([Op.CALL, Op.RETURN_CALL])
const INDIRECT_CALLS: ReadonlySet<number> = new Set([Op.CALL_INDIRECT, Op.RETURN_CALL_INDIRECT])
const HINTS = "metadata.code.branch_hint"
enum Segment {
  PASSIVE = 1,
  /** Or it is declared, when it is passive too. */
  WITH_TABLE = 2,
  EXPRESSIONS = 4,
}

interface Body {
  readonly func: number
  /** Where its length is. */
  readonly start: number
  /** Where its instructions begin, after the locals. */
  readonly code: number
  readonly end: number
}
/** What a program has, as far as it matters for who can call whom. */
interface Shape {
  readonly parts: readonly Part[]
  readonly fatal: number
  readonly countdown: number
  readonly bodies: readonly Body[]
  /** The type of each function, as text, so that two equal types are one. */
  readonly types: readonly string[]
  /** The types by their number. */
  readonly signatures: readonly string[]
  /** Functions that a call through a table can reach. */
  readonly inTables: ReadonlySet<number>
}
export interface Fewer {
  readonly bytes: Uint8Array<ArrayBuffer>
  readonly functions: number
  readonly kept: number
}

const partOf = (parts: readonly Part[], id: Section): Part | undefined => parts.find((part) => part.id === id)
function each(bytes: Uint8Array, part: Part | undefined, read: (cursor: Cursor, at: number) => void): void {
  if (!part) return
  const cursor = new Cursor(bytes, part.from)
  const count = cursor.u32()
  for (let at = 0; at < count; at++) read(cursor, at)
}
function limits(cursor: Cursor): void {
  const flags = cursor.byte()
  cursor.skip()
  if (flags & 1) cursor.skip()
}

/** `notCalled` is a table that only the copies of a fork call through. */
function shapeOf(bytes: Uint8Array, notCalled: ReadonlySet<number>): Shape {
  const parts = sections(bytes)
  const signatures: string[] = []
  each(bytes, partOf(parts, Section.TYPE), (cursor) => {
    const from = cursor.at
    if (cursor.byte() !== FUNCTION_TYPE) throw new Error("a type that is not a function")
    for (let lists = 0; lists < 2; lists++) for (let left = cursor.u32(); left > 0; left--) skipType(cursor)
    signatures.push(Buffer.from(bytes.subarray(from, cursor.at)).toString("hex"))
  })
  const types: string[] = []
  let fatal = -1
  let globals = 0
  each(bytes, partOf(parts, Section.IMPORT), (cursor) => {
    cursor.name()
    const name = cursor.name()
    const kind: Kind = cursor.byte()
    if (kind === Kind.FUNCTION) {
      if (name === FATAL) fatal = types.length
      types.push(signatures[cursor.u32()]!)
    } else if (kind === Kind.MEMORY) limits(cursor)
    else throw new Error("an import of another kind")
  })
  const imported = types.length
  each(bytes, partOf(parts, Section.FUNCTION), (cursor) => void types.push(signatures[cursor.u32()]!))
  each(bytes, partOf(parts, Section.GLOBAL), (cursor) => {
    skipType(cursor)
    cursor.byte()
    walk(cursor, () => {})
    globals++
  })
  const bodies: Body[] = []
  each(bytes, partOf(parts, Section.CODE), (cursor, at) => {
    const start = cursor.at
    const length = cursor.u32()
    const end = cursor.at + length
    for (let groups = cursor.u32(); groups > 0; groups--) {
      cursor.skip()
      skipType(cursor)
    }
    bodies.push({ func: imported + at, start, code: cursor.at, end })
    cursor.at = end
  })
  // The build puts the countdown after all other globals.
  return { parts, fatal, countdown: globals - 1, bodies, types, signatures, inTables: tableFunctions(bytes, partOf(parts, Section.ELEMENT), notCalled) }
}
function tableFunctions(bytes: Uint8Array, part: Part | undefined, notCalled: ReadonlySet<number>): Set<number> {
  const found = new Set<number>()
  each(bytes, part, (cursor) => {
    const flags = cursor.u32()
    const isActive = !(flags & Segment.PASSIVE)
    const table = isActive && flags & Segment.WITH_TABLE ? cursor.u32() : 0
    if (isActive) walk(cursor, () => {})
    if (flags & (Segment.PASSIVE | Segment.WITH_TABLE)) cursor.byte()
    const add = (func: number): void => void (notCalled.has(table) || found.add(func))
    for (let left = cursor.u32(); left > 0; left--) {
      if (!(flags & Segment.EXPRESSIONS)) add(cursor.u32())
      else walk(cursor, () => {}, (op, at) => void (op === REF_FUNC && add(new Cursor(bytes, at + 1).u32())))
    }
  })
  return found
}

/** Which functions each one can call. */
function callsOf(bytes: Uint8Array, { bodies, signatures, types, inTables }: Shape, notCalled: ReadonlySet<number>): Map<number, readonly number[]> {
  const byType = Map.groupBy(inTables, (func) => types[func]!)
  const calls = new Map<number, readonly number[]>()
  for (const { func, code } of bodies) {
    const targets = new Set<number>()
    walk(new Cursor(bytes, code), () => {}, (op, at) => {
      const cursor = new Cursor(bytes, at + 1)
      if (CALLS.has(op)) targets.add(cursor.u32())
      if (!INDIRECT_CALLS.has(op)) return
      const type = signatures[cursor.u32()]!
      if (!notCalled.has(cursor.u32())) for (const target of byType.get(type) ?? []) targets.add(target)
    })
    calls.set(func, Array.from(targets))
  }
  return calls
}
/**
 * Functions so that every cycle of calls has one of them: those that a search in depth finds called from below themselves.
 * All functions on a cycle would be far more, because each call through a table can reach every function of its type there.
 */
export function onEachCycle(calls: ReadonlyMap<number, readonly number[]>): Set<number> {
  const found = new Set<number>()
  const seen = new Set<number>()
  const above = new Set<number>()
  for (const root of calls.keys()) {
    if (seen.has(root)) continue
    const path = [{ func: root, next: 0 }]
    seen.add(root)
    above.add(root)
    while (path.length > 0) {
      const top = path.at(-1)!
      const target = calls.get(top.func)![top.next++]
      if (target === undefined) {
        above.delete(top.func)
        path.pop()
        continue
      }
      if (above.has(target)) found.add(target)
      if (!calls.has(target) || seen.has(target)) continue
      seen.add(target)
      above.add(target)
      path.push({ func: target, next: 0 })
    }
  }
  return found
}
/** Whether every cycle has one of `marked`: without them no cycle is left. */
function isBroken(calls: ReadonlyMap<number, readonly number[]>, marked: ReadonlySet<number>): boolean {
  const left = new Map(Array.from(calls).filter(([func]) => !marked.has(func)))
  return onEachCycle(new Map(Array.from(left, ([func, targets]) => [func, targets.filter((target) => left.has(target))]))).size === 0
}

/** As `checkpoint` in `crates/wafflify/src/interrupt/code.rs` writes it. */
const checkOf = (countdown: number, fatal: number): Uint8Array =>
  new Uint8Array([Op.GLOBAL_GET].concat(
    u32(countdown), Op.I32_CONST, 1, Op.I32_SUB, Op.GLOBAL_SET, u32(countdown), Op.GLOBAL_GET, u32(countdown),
    Op.I32_EQZ, Op.IF, VOID, Op.I32_CONST, i32(INTERVAL), Op.GLOBAL_SET, u32(countdown),
    Op.CALL, u32(fatal), Op.IF, VOID, Op.UNREACHABLE, Op.END, Op.END,
  ))
const starts = (bytes: Uint8Array, at: number, what: Uint8Array): boolean => what.every((byte, i) => bytes[at + i] === byte)

export function fewerChecks(source: Uint8Array): Fewer {
  const map = WebAssembly.Module.customSections(new WebAssembly.Module(source as BufferSource), "wafflify.rewind_map").length > 0 ? extractRewindMap(source) : undefined
  const notCalled = new Set(map ? [map.funcsTableIdx, map.copiesTableIdx] : [])
  const shape = shapeOf(source, notCalled)
  const { parts, bodies } = shape
  const check = checkOf(shape.countdown, shape.fatal)
  const calls = callsOf(source, shape, notCalled)
  const again = onEachCycle(calls)
  if (!isBroken(calls, again)) throw new Error("a cycle of calls without a check")
  const chunks: Uint8Array[] = []
  let kept = 0
  let withCheck = 0
  for (const { func, start, code, end } of bodies) {
    const has = starts(source, code, check)
    withCheck += Number(has)
    if (!has || again.has(func)) {
      kept += Number(has)
      chunks.push(source.subarray(start, end))
      continue
    }
    const from = new Cursor(source, start)
    from.skip()
    chunks.push(new Uint8Array(u32(end - from.at - check.length)), source.subarray(from.at, code), source.subarray(code + check.length, end))
  }
  if (withCheck < bodies.length / 2) throw new Error(`only ${withCheck} of ${bodies.length} functions begin with a check`)
  const all: Uint8Array[] = [source.subarray(0, parts[0]!.from - 1 - u32(parts[0]!.end - parts[0]!.from).length)]
  for (const { id, from, end } of parts) {
    // Where the branches are has changed, and the hints for them are only for speed.
    if (id === Section.CUSTOM && new Cursor(source, from).name() === HINTS) continue
    const content = id === Section.CODE ? Buffer.concat([new Uint8Array(u32(bodies.length)), ...chunks]) : source.subarray(from, end)
    all.push(new Uint8Array([id].concat(u32(content.length))), content)
  }
  return { bytes: new Uint8Array(Buffer.concat(all)), functions: withCheck, kept }
}
if (import.meta.main) {
  for (const path of process.argv.slice(2)) {
    const source = await Bun.file(path).bytes()
    const { bytes, functions, kept } = fewerChecks(source)
    console.log(path.split("/").at(-1), `${functions} functions had a check, ${kept} keep it`, `${source.length} bytes, now ${bytes.length}`, WebAssembly.validate(bytes) ? "valid" : "NOT VALID")
  }
}
