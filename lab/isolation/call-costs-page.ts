/** Runs in a page, for `call-costs.ts`: a Wasm function makes the same calls again and again, on one side and then on the other. */
import { makeSide as makeBefore } from "#before"
import { I32, Op, VOID } from "../combined/wasm-code.ts"
import { type Descriptors, makeSide, type Side } from "./call-costs-side.ts"
import { build, call, constant, DROP, I64, type Import, wide } from "./module.ts"

const WASI = "wasi_snapshot_preview1"
const FS = "runtime_fs"
const ROUNDS = 16
const WARMING = 8
const ROUND_MS = 1.5
const TRIES = 5
const [LIST, OUT, STAT, DATA] = [0x400, 0x500, 0x600, 0x10000]
const SHORT = 0x700
const LONG = 0x800
const PATHS = { [SHORT]: "/open/a", [LONG]: "/home/u/pub/deep/er/../../../file" } as const
/** In this order: before, after, before again, after again. */
export interface Row { readonly name: string; readonly ns: readonly number[] }
const MODES = { "a memory of its own": false, "a memory that threads share": true }

type Args = readonly (number | bigint)[]
const imported = (module: string, name: string, types: string): Import => ({ module, name, params: Array.from(types, (type) => (type === "I" ? I64 : I32)), results: [I32] })
const IMPORTS = [
  imported(WASI, "fd_write", "iiii"), imported(WASI, "fd_read", "iiii"), imported(WASI, "fd_pread", "iiiIi"), imported(WASI, "fd_pwrite", "iiiIi"),
  imported(FS, "path_open_mode", "iiiiiIIiii"), imported(WASI, "fd_close", "i"), imported(FS, "path_filestat_ext", "iiiiii"),
]
const at = (name: string, ...args: Args): number[] =>
  args.flatMap((arg) => (typeof arg === "bigint" ? wide(arg) : constant(arg))).concat(call(IMPORTS.findIndex((one) => one.name === name)), DROP)

/** The list of a call: so many pieces of so many bytes. */
const list = (count: number, size: number): number[] => Array.from({ length: count }, (_, i) => [DATA + i * size, size]).flat()
interface Case { readonly code: readonly number[]; readonly list?: readonly number[] }
type Path = typeof SHORT | typeof LONG
function casesOf({ nothing, file, from, to, next }: Descriptors): Readonly<Record<string, Case>> {
  const open = (path: Path): Case => ({ code: at("path_open_mode", -2, 1, path, PATHS[path].length, 0, 2n, 0n, 0, 0, OUT).concat(at("fd_close", next)) })
  const stat = (path: Path): Case => ({ code: at("path_filestat_ext", -2, 1, path, PATHS[path].length, STAT, 96) })
  const pipe = (count: number, size: number): Case => ({ list: list(count, size), code: at("fd_write", to, LIST, count, OUT).concat(at("fd_read", from, LIST, count, OUT)) })
  return {
    "write of 1 piece to /dev/null": { list: list(1, 100), code: at("fd_write", nothing, LIST, 1, OUT) },
    "write of 2 pieces to /dev/null": { list: list(2, 100), code: at("fd_write", nothing, LIST, 2, OUT) },
    "write of 1 byte to a pipe, and read": pipe(1, 1),
    "write of 2 pieces to a pipe, and read": pipe(2, 50),
    "write of 8 pieces to a pipe, and read": pipe(8, 50),
    "write of 4096 bytes to a pipe, and read": pipe(1, 4096),
    "read at the end of a file": { list: list(1, 100), code: at("fd_read", file, LIST, 1, OUT) },
    "pread of 100 bytes": { list: list(1, 100), code: at("fd_pread", file, LIST, 1, 0n, OUT) },
    "pread of 4096 bytes": { list: list(1, 4096), code: at("fd_pread", file, LIST, 1, 0n, OUT) },
    "pwrite of 100 bytes": { list: list(1, 100), code: at("fd_pwrite", file, LIST, 1, 0n, OUT) },
    "open and close": open(SHORT),
    "open and close, long path": open(LONG),
    stat: stat(SHORT),
    "stat, long path": stat(LONG),
  }
}
/** `times` times the calls. */
const programOf = (cases: ReturnType<typeof casesOf>): WebAssembly.Module => new WebAssembly.Module(build({ imports: IMPORTS, functions: Object.entries(cases).map(([name, { code }]) => ({
  params: [I32], export: name, code: [Op.LOOP, VOID].concat(code, Op.LOCAL_GET, 0, constant(1), Op.I32_SUB, Op.LOCAL_TEE, 0, Op.BR_IF, 0, Op.END),
})) }))
interface Running { readonly side: Side; readonly cases: ReturnType<typeof casesOf>; readonly loops: Readonly<Record<string, (times: number) => void>> }
function run(make: typeof makeSide, isShared: boolean): Running {
  const side = make(IMPORTS, isShared)
  const bytes = new Uint8Array(side.memory)
  for (const [at, path] of Object.entries(PATHS)) bytes.set(new TextEncoder().encode(path), Number(at))
  const cases = casesOf(side.descriptors)
  return { side, cases, loops: new WebAssembly.Instance(programOf(cases), side.imports).exports as unknown as Running["loops"] }
}
/** Other work on the computer makes a round longer and never shorter, so the faster ones say more. */
const fast = (values: readonly number[]): number => values.toSorted((a, b) => a - b)[values.length >> 2]!
function time({ side, cases, loops }: Running, name: string, times: number): number {
  new Uint32Array(side.memory, LIST, 32).set(cases[name]!.list ?? [])
  const started = performance.now()
  loops[name]!(times)
  return performance.now() - started
}
/** A call that goes wrong would be quicker, so what each case answers is compared. The words up to the size of a file say which one it is. */
function check({ side }: Running, name: string): string {
  const { memory } = side
  return `${name}: ${new Int32Array(memory, OUT, 1)[0]}, ${new Int32Array(memory, STAT, 10).join(" ")}`
}
function repeats(one: Running, name: string): number {
  let times = 64
  while (times < 2 ** 22 && Math.min(...Array.from({ length: TRIES }, () => time(one, name, times))) < ROUND_MS) times *= 2
  return times
}
/** Nanoseconds for one turn of each case, on each side. */
function compare(mode: string, isShared: boolean): Row[] {
  const sides = [run(makeBefore, isShared), run(makeSide, isShared), run(makeBefore, isShared), run(makeSide, isShared)]
  return Object.keys(sides[0]!.cases).map((name) => {
    for (const { side } of sides) new Int32Array(side.memory, OUT, 128).fill(-1)
    for (const one of sides) time(one, name, 1)
    const answers = new Set(sides.map((one) => check(one, name)))
    if (answers.size > 1) throw new Error(Array.from(answers).join(" but "))
    const times = repeats(sides[0]!, name)
    for (let i = 0; i < WARMING; i++) for (const one of sides) time(one, name, times)
    const taken = sides.map((): number[] => [])
    for (let round = 0; round < ROUNDS; round++)
      for (const i of round % 2 ? [0, 1, 2, 3] : [3, 2, 1, 0]) taken[i]!.push((time(sides[i]!, name, times) * 1e6) / times)
    return { name: `${mode}; ${name}`, ns: taken.map(fast) }
  })
}
Object.assign(globalThis, { callCosts: () => Object.entries(MODES).flatMap(([mode, isShared]) => compare(mode, isShared)) })
