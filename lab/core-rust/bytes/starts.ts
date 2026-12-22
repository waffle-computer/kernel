/** What the Rust module costs before its first call: compile it, make its instance in a Worker, and the part beside a program. */
import { newMemory, storeLayout } from "../../combined/kernel/memory.ts"
import { type CoreModules, RustCore } from "../core.ts"

const TIMES = 30
const WORKER = 1
export interface Times {
  readonly median: number
  readonly p95: number
}
/** Milliseconds. */
export type StartCosts = Record<string, Times>
export async function startCosts(load: (name: string) => Promise<BufferSource>): Promise<StartCosts> {
  const [kernel, bridge] = await Promise.all([load("kernel"), load("bridge")])
  const tables = newMemory(storeLayout())
  const program = new WebAssembly.Memory({ initial: 1 })
  const modules: CoreModules = { kernel: await WebAssembly.compile(kernel), bridge: await WebAssembly.compile(bridge), tables }
  const core = new RustCore(modules, WORKER)
  const costs: StartCosts = {}
  const measure = async (name: string, work: () => unknown): Promise<void> => {
    const taken: number[] = []
    for (let i = 0; i < TIMES; i++) {
      const started = performance.now()
      const done = work()
      if (done instanceof Promise) await done
      taken.push(performance.now() - started)
    }
    taken.sort((a, b) => a - b)
    costs[name] = { median: taken[TIMES >> 1]!, p95: taken[Math.floor(TIMES * 0.95)]! }
  }
  await measure("compile kernel", () => WebAssembly.compile(kernel))
  await measure("compile bridge", () => WebAssembly.compile(bridge))
  await measure("compile both at once, not async", () => [new WebAssembly.Module(kernel), new WebAssembly.Module(bridge)])
  await measure("instance in a Worker, and clear its area", () => new RustCore(modules, WORKER))
  await measure("instance beside a program", () => core.beside(program, imports()))
  return costs
}
const imports = (): WebAssembly.Imports => ({ wasi_snapshot_preview1: { fd_close: () => 0 } })
