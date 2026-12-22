/**
 * A random program that first prints a digest of everything it can see of its instance, and then changes all it can
 * reach. Whoever runs it twice in one instance must get the same digest twice.
 */
import { SignalMode } from "../abi/wire.ts"
import { I32, Misc, Op, u32, VOID } from "../combined/wasm-code.ts"
import type { Random } from "./fuzz-program.ts"
import { build, call, constant, DROP, EXTERNREF, type Func, I64, type Import, type Shape, wide } from "./module.ts"

const PAGE = 65536
const WASI = "wasi_snapshot_preview1"
const PROC = "runtime_proc"
const IMPORTS: readonly Import[] = [
  { module: WASI, name: "fd_write", params: [I32, I32, I32, I32], results: [I32] },
  { module: WASI, name: "proc_exit", params: [I32], results: [] },
  { module: PROC, name: "signal", params: [I32, I32], results: [I32] },
  { module: PROC, name: "kill", params: [I32, I32], results: [I32] },
  { module: PROC, name: "claim_signal", params: [I32], results: [I32] },
]
enum Call { WRITE = 0, EXIT = 1, SIGNAL = 2, KILL = 3, CLAIM = 4 }
const F32 = 0x7d
const F64 = 0x7c
const V128 = 0x7b
const FUNCREF = 0x70
const SIMD = 0xfd
const USR1 = 10
const TABLE_SIZE = 4
/** Locals of the program's main function. */
const [AT, HASH, SCRATCH] = [0, 1, 2]
/** Opcodes that nobody else needs. */
const [ELSE, UNREACHABLE, TABLE_GET, LOAD, STORE, STORE8, XOR, AND, MUL, SHL, GE_U, IS_NULL, WRAP, SHR_U64] =
  [0x05, 0x00, 0x25, 0x28, 0x36, 0x3a, 0x73, 0x71, 0x6c, 0x74, 0x4f, 0xd1, 0xa7, 0x88]

const get = (local: number): number[] => [Op.LOCAL_GET, local]
const set = (local: number): number[] => [Op.LOCAL_SET, local]
const readGlobal = (index: number): number[] => [Op.GLOBAL_GET].concat(u32(index))
/** Take the i32 on the stack into the digest. */
const mix = set(SCRATCH).concat(get(HASH), get(SCRATCH), XOR, constant(0x0100_0193), MUL, constant(0x9e37), Op.I32_ADD, set(HASH))
/** `for (at = from; at < end; at += step) code`, where `end` is some code. */
const loop = (from: number, end: readonly number[], step: number, code: readonly number[]): number[] =>
  constant(from).concat(set(AT), Op.BLOCK, VOID, Op.LOOP, VOID, get(AT), end, GE_U, Op.BR_IF, 1, code, get(AT), constant(step), Op.I32_ADD, set(AT), Op.BR, 0, Op.END, Op.END)

interface GlobalKind {
  readonly type: number
  readonly first: (random: Random) => number[]
  readonly digest: (read: readonly number[]) => number[]
}
const floats = (bytes: number) => (random: Random): number[] => Array.from({ length: bytes }, () => random.below(256))
const isNull = (read: readonly number[]): number[] => read.concat(IS_NULL, mix)
const GLOBALS: readonly GlobalKind[] = [
  { type: I32, first: (random) => constant(random.next()), digest: (read) => read.concat(mix) },
  { type: I64, first: (random) => wide((BigInt(random.next()) << 32n) | BigInt(random.next())), digest: (read) => read.concat(WRAP, mix, read, wide(32n), SHR_U64, WRAP, mix) },
  { type: F32, first: (random) => [0x43].concat(floats(4)(random)), digest: (read) => read.concat(0xbc, mix) },
  { type: F64, first: (random) => [0x44].concat(floats(8)(random)), digest: (read) => read.concat(0xbd, WRAP, mix, read, 0xbd, wide(32n), SHR_U64, WRAP, mix) },
  { type: V128, first: (random) => [SIMD, 0x0c].concat(floats(16)(random)), digest: (read) => [0, 1, 2, 3].flatMap((lane) => read.concat(SIMD, 0x1b, lane, mix)) },
  { type: FUNCREF, first: (random) => (random.chance(50) ? [0xd0, FUNCREF] : [0xd2, IMPORTS.length + 1]), digest: isNull },
  { type: EXTERNREF, first: () => [0xd0, EXTERNREF], digest: isNull },
]

/** How it ends. The last ones leave an instance that nobody may use again. */
enum End { RETURN = 0, EXIT = 1, IN_HANDLER = 2, TRAP = 3, DEEP = 4 }
type Data = NonNullable<Shape["data"]>
export interface Dirty { readonly bytes: Uint8Array<ArrayBuffer>; readonly what: string }

export function dirtyProgram(random: Random): Dirty {
  const pages = 1 + random.below(3)
  const kinds = Array.from({ length: 1 + random.below(8) }, () => random.of(GLOBALS))
  const firsts = kinds.map(({ first }) => first(random))
  const has = { table: random.chance(60), passive: random.chance(40), start: random.chance(30), data: random.chance(80), handler: random.chance(60) }
  // Things that no reset puts back. Such a program must get a new instance each time.
  const lasting = { table: has.table && random.chance(40), drop: has.passive && random.chance(50) }
  const end: End = has.handler ? random.below(5) : random.of([End.RETURN, End.EXIT, End.TRAP, End.DEEP])
  const size = [Op.MEMORY_SIZE, 0]
  const bytesNow = size.concat(constant(16), SHL)
  const passive = has.data ? 1 : 0

  const digest = [
    size.concat(mix),
    kinds.flatMap(({ digest: take }, i) => take(readGlobal(i))),
    // Four gibibytes would be 0, but no program here gets there.
    loop(0, bytesNow, 4, get(AT).concat(LOAD, 2, 0, mix)),
    has.table ? loop(0, [0xfc, 0x10, 0], 1, get(AT).concat(TABLE_GET, 0, IS_NULL, Op.IF, VOID, constant(77), mix, ELSE, get(AT), Op.CALL_INDIRECT, u32(IMPORTS.length + 1), 0, mix, Op.END)) : [],
    has.table ? [0xfc, 0x10, 0].concat(mix) : [],
    has.passive ? constant(PAGE - 64).concat(constant(0), constant(16), Op.MISC, Misc.MEMORY_INIT, passive, 0, loop(PAGE - 64, constant(PAGE - 48), 4, get(AT).concat(LOAD, 2, 0, mix))) : [],
  ].flat()
  // Eight letters and a newline at 32, and the piece that says so at 16.
  const print = loop(0, constant(8), 1, get(AT).concat(get(HASH), get(AT), constant(4), MUL, Op.I32_SHR_U, constant(15), AND, constant(97), Op.I32_ADD, STORE8, 0, 32)).concat(
    constant(40), constant(10), STORE8, 0, 0, constant(16), constant(32), STORE, 2, 0, constant(20), constant(9), STORE, 2, 0,
    constant(1), constant(16), constant(1), constant(24), call(Call.WRITE), DROP,
  )
  const anywhere = (): number[] => (random.chance(30) ? bytesNow.concat(constant(4 + random.below(64)), Op.I32_SUB) : constant(random.below(pages * PAGE - 4)))
  const smear = (): number[] => {
    const kind = random.below(6)
    const index = random.below(kinds.length)
    if (kind === 0) return anywhere().concat(constant(random.next()), STORE, 0, 0)
    if (kind === 1) return constant(random.below(pages * PAGE - 5000)).concat(constant(1 + random.below(255)), constant(random.below(5000)), Op.MISC, Misc.MEMORY_FILL, 0)
    if (kind === 2) return constant(random.below(4)).concat(Op.MEMORY_GROW, 0, DROP, anywhere(), constant(-1), STORE, 0, 0)
    if (kind === 3 && lasting.table) return random.of([
      constant(random.below(TABLE_SIZE)).concat(0xd0, FUNCREF, Op.TABLE_SET, 0),
      [0xd0, FUNCREF].concat(constant(3), Op.MISC, Misc.TABLE_GROW, 0, DROP),
      constant(0).concat(0xd0, FUNCREF, constant(2), Op.MISC, Misc.TABLE_FILL, 0),
      constant(0).concat(constant(1), constant(2), Op.MISC, Misc.TABLE_COPY, 0, 0),
    ])
    if (kind === 4 && lasting.drop) return [Op.MISC, Misc.DATA_DROP, passive]
    return kinds[index]!.first(random).concat(Op.GLOBAL_SET, u32(index))
  }
  const smears = (count: number): number[] => Array.from({ length: count }, smear).flat()
  const raise = constant(USR1).concat(constant(SignalMode.HANDLE), call(Call.SIGNAL), DROP, constant(0), constant(USR1), call(Call.KILL), DROP)
  const leave: Record<End, number[]> = {
    [End.RETURN]: [],
    [End.EXIT]: constant(3).concat(call(Call.EXIT)),
    [End.IN_HANDLER]: raise,
    [End.TRAP]: [UNREACHABLE],
    [End.DEEP]: call(IMPORTS.length + 2),
  }
  const main = digest.concat(print, smears(20), has.handler && end !== End.IN_HANDLER ? raise : [], smears(5), leave[end])
  const functions: Func[] = [
    { code: main, locals: [I32, I32, I32], export: "_start" },
    { code: constant(random.next()), results: [I32] },
    { code: call(IMPORTS.length + 2) },
  ]
  const handled = constant(PAGE - 128).concat(call(Call.CLAIM), DROP, smears(6), end === End.IN_HANDLER ? constant(4).concat(call(Call.EXIT)) : [], constant(1))
  if (has.handler) functions.push({ code: handled, results: [I32], export: "__waffle_signal_dispatch" })
  if (has.start) functions.push({ code: smears(3) })
  const shape: Shape = {
    imports: IMPORTS, functions, pages,
    globals: kinds.map(({ type }, i) => [type, 1].concat(firsts[i]!, Op.END)),
    ...(has.table && { table: TABLE_SIZE, elements: [IMPORTS.length + 1, IMPORTS.length + 1] }),
    ...(has.start && { start: IMPORTS.length + functions.length - 1 }),
    // A function that a global or a function body refers to must be named somewhere outside of the bodies.
    exports: [["constant", 0, IMPORTS.length + 1]],
    data: ((has.data ? [{ at: 64 + random.below(pages * PAGE - 200), bytes: new Uint8Array(random.below(100)).fill(0xab) }] : []) as Data).concat(has.passive ? [{ bytes: new Uint8Array(16).fill(0xcd) }] : []),
  }
  const list = Object.entries({ ...has, "changes the table": lasting.table, "drops data": lasting.drop }).filter(([, is]) => is).map(([name]) => name)
  return { bytes: build(shape), what: `${pages} pages, ${kinds.length} globals, ${list.join(", ")}, ends by ${End[end]}` }
}
