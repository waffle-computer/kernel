// Runs many programs one after the other in one Worker and never lets go of the thread, as a shell does.
export enum Dead {
  /** Every program brings a plain memory. */
  Own = "own",
  /** Every program brings a shared memory, as a program with threads does. */
  Shared = "shared",
  /** One plain memory is cleared and handed on. */
  Given = "given",
  GivenShared = "given shared",
}
export interface DeadRequest {
  readonly kind: Dead
  readonly count: number
  /** Return to the event loop after this many. Zero never does. */
  readonly turnEvery: number
  /** Ask for an impossible buffer before the sleep, which makes V8 collect. */
  readonly collect?: boolean
  /** Then sleep on this word and never come back. */
  readonly sleep?: SharedArrayBuffer
}
const PAGE = 65536
const PAGES = 18
const MAXIMUM = 4096
/** (module (import "env" "memory" (memory 1 4096)) (func (export "f"))), plain or shared. */
const program = (shared: boolean) =>
  new WebAssembly.Module(
    new Uint8Array([
      0, 97, 115, 109, 1, 0, 0, 0, 1, 4, 1, 96, 0, 0, 2, 17, 1, 3, 101, 110, 118, 6, 109, 101, 109, 111, 114, 121, 2, shared ? 3 : 1, 1, 128, 32,
      3, 2, 1, 0, 7, 5, 1, 1, 102, 0, 0, 10, 4, 1, 2, 0, 11,
    ]),
  )

if (typeof document === "undefined")
  self.onmessage = ({ data }: MessageEvent<DeadRequest>) => void runAll(data).catch((error) => self.postMessage({ done: 0, broken: String(error) }))

function collected(): number {
  const start = performance.now()
  try {
    new ArrayBuffer(2 ** 40)
  } catch {}
  return performance.now() - start
}

async function runAll({ kind, count, turnEvery, collect, sleep }: DeadRequest): Promise<void> {
  const shared = kind === Dead.Shared || kind === Dead.GivenShared
  const module = program(shared)
  const make = () => new WebAssembly.Memory({ initial: PAGES, maximum: MAXIMUM, shared })
  const kept = kind === Dead.Given || kind === Dead.GivenShared ? make() : undefined
  const times: number[] = []
  let failed: string | undefined
  let done = 0
  for (; done < count; done++) {
    const start = performance.now()
    try {
      const memory = kept ?? make()
      const bytes = new Uint8Array(memory.buffer)
      if (kept) bytes.fill(0)
      ;(new WebAssembly.Instance(module, { env: { memory } }).exports.f as () => void)()
      // What a small program touches: its data and one page of stack.
      bytes.fill(1, 0, 2 * PAGE)
    } catch (error) {
      failed = String(error)
      break
    }
    times.push(performance.now() - start)
    if (turnEvery > 0 && done % turnEvery === 0) await new Promise((resolve) => setTimeout(resolve))
  }
  times.sort((a, b) => a - b)
  const collectMs = collect ? collected() : undefined
  self.postMessage({ done, failed, collectMs, p50: times[times.length >> 1], p95: times[Math.floor(times.length * 0.95)], worst: times.at(-1) })
  if (sleep) Atomics.wait(new Int32Array(sleep), 0, 0)
}
