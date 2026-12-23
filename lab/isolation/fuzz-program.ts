/**
 * A random valid program: some hundred calls to the kernel with arguments that are often nearly right. Its memory holds
 * paths, lists of pieces, poll entries and requests to start programs, whose fields point at each other or nowhere.
 */
import { I32, Kind, Misc, Op, VOID } from "../combined/wasm-code.ts"
import { build, call, constant, DROP, type Func, I64, type Import, wide } from "./module.ts"

const PAGE = 65536
const PAGES = 2
const MEMORY = PAGES * PAGE
const CALLS = 160
const HANDLER_CALLS = 6
/** Results that may be descriptors or process numbers go here, and later arguments come from here. */
const RESULTS = MEMORY - 512
const RESULT_WORDS = 32

/** Small and repeatable: the same seed gives the same program everywhere. */
export class Random {
  constructor(private state: number) {}
  next(): number {
    this.state = (this.state + 0x6d2b79f5) | 0
    let t = Math.imul(this.state ^ (this.state >>> 15), 1 | this.state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return (t ^ (t >>> 14)) >>> 0
  }
  below(end: number): number {
    return this.next() % end
  }
  of<T>(list: readonly T[]): T {
    return list[this.below(list.length)]!
  }
  chance(percent: number): boolean {
    return this.below(100) < percent
  }
}

const EDGES = [0, 1, 2, 3, 7, 8, 63, 64, 127, 128, 255, 256, 4095, 4096, 65535, 65536, MEMORY - 8, MEMORY - 1, MEMORY, MEMORY + 1, 0x7fff_ffff, 0x8000_0000, 0xffff_fff8, 0xffff_ffff] as const
const WIDE_EDGES = [0n, 1n, 2n, 0x42n, 0x4002n, 4095n, 4096n, 65536n, 1n << 31n, 1n << 32n, (1n << 32n) + 4096n, 1n << 42n, 1n << 53n, (1n << 53n) + 1n, 1n << 62n, -1n, -4096n, -(1n << 63n)] as const
const PATHS = [
  "", ".", "..", "/", "//", "a", "a/", "a/b", "b", "./a", "../work/a", "/work/a/../b", "/neighbour", "/neighbour/../neighbour/f9", "/dev/null", "/dev/zero", "/dev/tty", "/dev/urandom", "/dev/fd/3",
  "/usr/bin/cat", "/usr/bin/dash", "/tmp", "/tmp/x", "l", "l/l", "a\0b", "\0", "\xff\xfe", "x".repeat(255), "x".repeat(256), "/".repeat(4000), "a/".repeat(2100),
] as const

interface Layout { readonly bytes: Uint8Array; readonly paths: readonly (readonly [at: number, length: number])[] }
/** Paths first, then structures of words, in which many words are addresses of other things here. */
function memoryOf(random: Random): Layout {
  const bytes = new Uint8Array(MEMORY - 1024)
  const view = new DataView(bytes.buffer)
  const paths: [number, number][] = []
  let at = 16
  for (const path of PATHS) {
    for (let i = 0; i < path.length; i++) bytes[at + i] = path.charCodeAt(i)
    paths.push([at, path.length])
    at += path.length + 1
  }
  for (at = (at + 7) & ~7; at < bytes.length - 4; at += 4) {
    const kind = random.below(10)
    if (kind < 3) view.setUint32(at, 0, true)
    else if (kind < 6) view.setUint32(at, random.of(paths)[0], true)
    else if (kind < 8) view.setUint32(at, random.below(bytes.length) & ~7, true)
    else if (kind === 8) view.setUint32(at, random.below(70), true)
    else view.setUint32(at, random.of(EDGES), true)
  }
  return { bytes, paths }
}

/** What would only stop the program, or hit others on purpose where nothing forbids it yet. */
const LEFT_OUT: ReadonlySet<string> = new Set(["proc_exit", "__waffle_fatal"])
/** Any program can end any other today. `hostile-cases.ts` shows that, so here a program may only hit itself. */
const SIGNALLING: ReadonlySet<string> = new Set(["kill", "kill_group", "proc_raise"])
/** They wait for as long as the program says. */
const RARE: ReadonlySet<string> = new Set(["poll_oneoff", "clock_nanosleep", "sigsuspend", "exec", "waitid", "spawn", "fd_sync", "sync"])

function argument(random: Random, layout: Layout, type: number, path: readonly [number, number]): number[] {
  if (type === I64) return wide(random.of(WIDE_EDGES))
  if (type !== I32) return type === 0x7d ? [0x43, 0, 0, 0, 0] : [0x44, 0, 0, 0, 0, 0, 0, 0, 0]
  const kind = random.below(12)
  if (kind < 3) return constant(random.below(8))
  if (kind < 5) return constant(RESULTS + random.below(RESULT_WORDS) * 4).concat(0x28, 2, 0)
  if (kind < 6) return constant(path[0])
  if (kind < 7) return constant(path[1])
  if (kind < 10) return constant(random.below(layout.bytes.length) & ~7)
  return constant(random.of(EDGES))
}
function oneCall(random: Random, layout: Layout, imports: readonly Import[]): number[] {
  let at = random.below(imports.length)
  if (RARE.has(imports[at]!.name) && random.chance(80)) at = random.below(imports.length)
  const { name, params, results } = imports[at]!
  const path = random.of(layout.paths)
  // A pointer and a length next to each other are most often a path.
  const isPath = params.findIndex((type, i) => i > 0 && type === I32 && params[i + 1] === I32)
  const usesPath = name.includes("path") && random.chance(80)
  const code = params.flatMap((type, i) => {
    if (SIGNALLING.has(name) && i === 0) return constant(0)
    if (usesPath && i === 0) return constant(random.of([3, 3, 3, -2, 4]))
    if (usesPath && i === isPath) return constant(path[0])
    if (usesPath && i === isPath + 1) return constant(path[1])
    return argument(random, layout, type, path)
  }).concat(call(at))
  if (results.length === 0) return code
  if (results[0] !== I32 || random.chance(50)) return code.concat(DROP)
  return code.concat(Op.LOCAL_SET, 0, constant(RESULTS + random.below(RESULT_WORDS) * 4), Op.LOCAL_GET, 0, 0x36, 2, 0)
}

/** Paths, as addresses and lengths, and all else that a word of its memory may be. For a second thread that changes them. */
export interface Words { readonly bytes: Uint8Array; next(): number }
export function wordsOf(seed: number): Words {
  const random = new Random(seed)
  const { bytes, paths } = memoryOf(random)
  const kinds = [() => random.of(paths)[0], () => random.of(paths)[1], () => random.below(bytes.length) & ~7, () => random.below(70), () => random.of(EDGES)]
  return { bytes, next: () => random.of(kinds)() }
}
/** Puts all of the first segment to the start of the memory. */
const fills = (length: number): number[] => constant(0).concat(constant(0), constant(length), Op.MISC, Misc.MEMORY_INIT, 0, 0)
/**
 * `all` are the imports that real programs have, with their types. `turns`: its memory is one that threads share, and it makes
 * its calls so many times.
 */
export function randomProgram(seed: number, all: readonly Import[], turns = 0): Uint8Array<ArrayBuffer> {
  const random = new Random(seed)
  const layout = memoryOf(random)
  const usable = all.filter(({ name }) => !LEFT_OUT.has(name))
  const imports = Array.from(new Set(Array.from({ length: 24 }, () => random.of(usable))))
  const calls = (count: number): number[] => Array.from({ length: count }, () => oneCall(random, layout, imports)).flat()
  const body = calls(CALLS)
  // Its memory grows between two calls, which moves it.
  const grow = [Op.I32_CONST, 1, Op.MEMORY_GROW, 0, DROP]
  const code = random.chance(50) ? calls(CALLS >> 1).concat(grow, body) : body
  const isShared = turns > 0
  const again = isShared ? fills(layout.bytes.length).concat(constant(turns), Op.LOCAL_SET, 1, Op.LOOP, VOID, code, Op.LOCAL_GET, 1, constant(1), Op.I32_SUB, Op.LOCAL_TEE, 1, Op.BR_IF, 0, Op.END) : code
  const functions: Func[] = [{ code: again, locals: isShared ? [I32, I32] : [I32], export: "_start" }]
  if (random.chance(40)) functions.push({ code: calls(HANDLER_CALLS).concat(constant(random.below(8))), locals: [I32], results: [I32], export: "__waffle_signal_dispatch" })
  if (random.chance(20)) functions.push({ code: calls(HANDLER_CALLS).concat(constant(random.below(5))), locals: [I32], results: [I32], export: "__wafflify_state" })
  return build({ imports, functions, pages: PAGES, shared: isShared, data: [{ ...(!isShared && { at: 0 }), bytes: layout.bytes }], exports: random.chance(10) ? [["_initialize", Kind.FUNCTION, imports.length]] : [] })
}
