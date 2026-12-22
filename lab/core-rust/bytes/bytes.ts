/**
 * What it costs to copy bytes between a program's memory and the shared one, when no module may have both. Each way is
 * called from a loop in Wasm, as `read` and `write` are.
 */
export const FILES = ["far", "near", "both"] as const
type Copy = (times: number, from: number, to: number, n: number) => void
const SIZES = [64, 1024, 4096, 65536] as const
const ROUNDS = 9
const BATCH_BYTES = 32 << 20
const PAGES = 32

/** Nanoseconds per copy, by way and size: median of the rounds. */
export type Costs = Record<string, Record<number, number>>
/** `both` is undefined where the engine refuses it. */
export async function copyCosts(load: (name: string) => Promise<BufferSource>): Promise<Costs> {
  const [far, near, both] = await Promise.all(FILES.map(async (name) => WebAssembly.compile(await load(name)).catch(() => undefined)))
  const program = new WebAssembly.Memory({ initial: PAGES })
  const kernel = new WebAssembly.Memory({ initial: PAGES, maximum: PAGES, shared: true })
  const [mine, shared] = [new Uint8Array(program.buffer), new Uint8Array(kernel.buffer)]
  for (let i = 0; i < mine.length; i++) mine[i] = shared[i] = i * 7
  const js = {
    write: (from: number, to: number, n: number) => shared.set(mine.subarray(from, from + n), to),
    read: (from: number, to: number, n: number) => mine.set(shared.subarray(from, from + n), to),
  }
  const memories = { program: { memory: program }, kernel: { memory: kernel } }
  const other = new WebAssembly.Instance(far!, memories).exports as WebAssembly.ModuleImports
  const ways = { ...new WebAssembly.Instance(near!, { ...memories, far: other, js }).exports, ...(both && new WebAssembly.Instance(both, memories).exports) } as unknown as Record<string, Copy>
  const costs: Costs = {}
  const names = Object.keys(ways)
  const times = new Map<string, number[]>()
  for (let round = 0; round < ROUNDS; round++) for (const name of names) for (const size of SIZES) {
    const count = Math.max(1, Math.min(100_000, BATCH_BYTES / size))
    const started = performance.now()
    ways[name]!(count, 65536, 1 << 20, size)
    const ns = ((performance.now() - started) * 1e6) / count
    times.set(`${name} ${size}`, (times.get(`${name} ${size}`) ?? []).concat(ns))
  }
  for (const name of names) {
    costs[name] = {}
    for (const size of SIZES) costs[name]![size] = Math.round(times.get(`${name} ${size}`)!.toSorted((a, b) => a - b)[ROUNDS >> 1]! * 10) / 10
  }
  return costs
}
