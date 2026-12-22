/** What counting the bytes of long instructions costs, and what a program costs to look through. Runs in a page, for `costs.ts`. */
import { prepare as prepareBefore } from "#before"
import { ASK, Ask } from "../combined/first-memory.ts"
import { prepare } from "../combined/prepare.ts"
import { I32, Misc, Op, VOID } from "../combined/wasm-code.ts"
import { rewriteInterruptsOwned } from "../../packages/waffle/interrupt/rewriter-internal.ts"
import { build, call, constant, type Func } from "./module.ts"

const MIB = 1 << 20
const SPACE_MIB = 33
const PAGES_PER_MIB = 16
const ROUNDS = 15
const ROUND_MS = 4
const [SIZE, TIMES] = [0, 1]

/** `times` times `memory.fill` or `memory.copy` of `size` bytes. */
const repeated = (name: string, instruction: readonly number[]): Func => ({
  params: [I32, I32], export: name,
  code: [Op.LOOP, VOID].concat(instruction, Op.LOCAL_GET, TIMES, constant(1), Op.I32_SUB, Op.LOCAL_TEE, TIMES, Op.BR_IF, 0, Op.END),
})
const program = (): Uint8Array<ArrayBuffer> => build({ pages: SPACE_MIB * PAGES_PER_MIB, functions: [
  repeated("fill", constant(MIB).concat(constant(1), Op.LOCAL_GET, SIZE, Op.MISC, Misc.MEMORY_FILL, 0)),
  repeated("copy", constant(MIB).concat(constant(17 * MIB), Op.LOCAL_GET, SIZE, Op.MISC, Misc.MEMORY_COPY, 0, 0)),
] })
type Loop = (size: number, times: number) => void
type Side = Readonly<Record<string, Loop>>

function pauser(): Function {
  // Like the kernel's: a Wasm function around one of JavaScript.
  const type = { params: [I32], results: [I32] }
  const module = new WebAssembly.Module(build({ imports: [{ module: "a", name: "b", ...type }], functions: [{ ...type, code: [Op.LOCAL_GET, 0].concat(call(0)), export: "c" }] }))
  return new WebAssembly.Instance(module, { a: { b: () => 0 } }).exports.c as Function
}
function sides(): Readonly<Record<string, Side>> {
  const open = (bytes: Uint8Array<ArrayBuffer>): Side => {
    const { exports } = new WebAssembly.Instance(new WebAssembly.Module(bytes))
    if (exports[ASK]) (exports[ASK] as WebAssembly.Table).set(Ask.PAUSE, pauser())
    return exports as unknown as Side
  }
  const source = program()
  return { before: open(prepareBefore(source).bytes), after: open(prepare(source).bytes), "before again": open(prepareBefore(source).bytes) }
}
const middle = (list: readonly number[]): number => list.toSorted((a, b) => a - b)[list.length >> 1]!
function time(loop: Loop, size: number, times: number): number {
  const started = performance.now()
  loop(size, times)
  return performance.now() - started
}
/** Nanoseconds for one instruction, by operation and size. */
function bulk(): string[] {
  const all = sides()
  const names = Object.keys(all)
  return ["fill", "copy"].flatMap((op) => [8, 64, 512, 4096, 65536, MIB, 16 * MIB].map((size) => {
    let times = 1
    while (time(all.before![op]!, size, times) < ROUND_MS && times < 2 ** 24) times *= 2
    for (const name of names) time(all[name]![op]!, size, times)
    const taken = new Map(names.map((name) => [name, [] as number[]]))
    for (let round = 0; round < ROUNDS; round++) for (const name of names) taken.get(name)!.push((time(all[name]![op]!, size, times) * 1e6) / times)
    return `memory.${op} of ${size} bytes: ${names.map((name) => `${name} ${middle(taken.get(name)!).toFixed(1)} ns`).join(", ")}`
  }))
}
/** Milliseconds for each thing that is done with a program before it is compiled, and for compiling it. */
async function looks(name: string, bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const isPrepared = WebAssembly.Module.imports(await WebAssembly.compile(bytes)).some(({ name: field }) => field === "__waffle_fatal")
  const steps: Readonly<Record<string, () => unknown>> = {
    "prepare before": () => prepareBefore(bytes),
    "prepare now, vouched for": () => prepare(bytes),
    "prepare now, by a stranger": () => prepare(bytes, false, true),
    "prepare before again": () => prepareBefore(bytes),
    validate: () => WebAssembly.validate(bytes),
    // It takes only a program that has none yet.
    ...(!isPrepared && { "loop checks": () => rewriteInterruptsOwned(bytes) }),
    "compile before": () => WebAssembly.compile(prepareBefore(bytes).bytes),
    "compile now": () => WebAssembly.compile(prepare(bytes, false, true).bytes),
  }
  const taken = new Map(Object.keys(steps).map((step) => [step, [] as number[]]))
  for (let round = 0; round < 5; round++) for (const [step, work] of Object.entries(steps)) {
    const started = performance.now()
    await work()
    taken.get(step)!.push(performance.now() - started)
  }
  const sizes = `${bytes.length} bytes, prepared ${prepareBefore(bytes).bytes.length} before, ${prepare(bytes).bytes.length} now, ${prepare(bytes, false, true).bytes.length} by a stranger`
  return `${name}: ${sizes}; ${Array.from(taken, ([step, list]) => `${step} ${middle(list).toFixed(1)} ms`).join(", ")}`
}
Object.assign(globalThis, { costs: { bulk, looks: async (name: string) => looks(name, new Uint8Array(await (await fetch(`/programs/${name}.wasm`)).arrayBuffer())) } })
