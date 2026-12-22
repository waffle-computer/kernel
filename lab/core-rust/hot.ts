/**
 * What one call costs from a loop in Wasm, in an engine without a browser: to compare builds of one side quickly. It shows
 * the size of a difference between the sides, but `MEASURE.md` decides that one, in browsers. TypeScript's `sigprocmask` is
 * the quick one that programs try first. Usage: bun build --target=node --outfile=hot.mjs hot.ts, then node hot.mjs OUT_DIR [VERSION]
 */
import { readFileSync } from "node:fs"
import { narrow, SLOW } from "../abi/gate.ts"
import { FOLLOW, SIGNATURES } from "../combined/core/five.ts"
import { versionOf } from "../combined/core/version.ts"
import { makeWorld, stopClock, type World } from "../combined/core/world.ts"
import { RustCore } from "./core.ts"

const [dir = ".", name = "rust", rounds = "7"] = process.argv.slice(2)
type Loops = Record<"nothing" | "stat" | "open" | "dup" | "mask", (n: number, ...rest: number[]) => number>
const load = (file: string): WebAssembly.Module => new WebAssembly.Module(readFileSync(`${dir}/${file}`))
stopClock()
const version = versionOf(name === "rust" ? undefined : name)
await version.load?.()
const world: World = makeWorld(version)
const { five, guest, kernel, tasks } = world
/** As programs get it: the quick way first, which now and then asks for the other one. */
function mask(how: number, set: number, old: number): number {
  const first = five.quickMask ? five.quickMask(how, set, old) : SLOW
  return first === SLOW ? five.mask(how, set, old) : first
}
const imports: Record<string, Record<string, WebAssembly.ImportValue>> = {
  program: { memory: guest.memory },
  runtime_fs: { path_open_mode: narrow(SIGNATURES.open, five.open as never), path_filestat_ext: five.stat as never },
  runtime_proc: { fd_dup: five.dup as never, signal_mask: mask as never },
  wasi_snapshot_preview1: { fd_close: five.close as never },
}
if (name === "rust") new RustCore({ kernel: load("kernel.wasm"), bridge: load("bridge.wasm"), tables: kernel.memory }, kernel.worker).beside(guest.memory, imports).enter(tasks[0]!.slot)
const loops = new WebAssembly.Instance(load("hot.wasm"), imports).exports as unknown as Loops
let next = 1024
function put(path: string): [number, number] {
  const at = next
  next += 128
  for (let i = 0; i < path.length; i++) guest.bytes[at + i] = path.charCodeAt(i)
  return [at, path.length]
}
const DEEP = "/home/u/pub/deep/er"
const CREAT = 1
/** The right to read. */
const READ = 2
const cases: Record<string, (n: number) => number> = {
  nothing: (n) => loops.nothing(n),
  "stat deep": (n) => loops.stat(n, ...put(DEEP), 0),
  "stat missing": (n) => loops.stat(n, ...put("/usr/local/bin/clear"), 44),
  "stat link": (n) => loops.stat(n, ...put("/homel/file"), 0),
  "open close": (n) => loops.open(n, ...put("/etc/passwd"), 0),
  "dup close": (n) => loops.dup(n, 0),
  "mask same": (n) => loops.mask(n, 0),
  "mask changes": (n) => loops.mask(n, 1),
}
loops.open(1, ...put("/open/a"), CREAT)
five.open(-2, FOLLOW, ...put("/open/a"), 0, READ, 0, 0, 4096)
const COUNT = 200_000
const median = (list: number[]): number => list.toSorted((a, b) => a - b)[list.length >> 1]!
for (const [what, run] of Object.entries(cases)) {
  const times: number[] = []
  for (let round = 0; round < Number(rounds) + 2; round++) {
    next = 1024
    const started = performance.now()
    const wrong = run(COUNT)
    times.push(((performance.now() - started) * 1e6) / COUNT)
    if (wrong !== 0) throw new Error(`${what}: ${wrong} wrong`)
  }
  console.log(what.padEnd(14), median(times.slice(2)).toFixed(1).padStart(8), "ns")
}
