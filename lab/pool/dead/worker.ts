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
  /** What a sleeper tries when a Worker that needs a memory wakes it. */
  readonly collect?: Collect
  /** Word 0 is what sleepers wait on. A Worker that gets no memory adds one and notifies them. */
  readonly bell: SharedArrayBuffer
  /** Sleep in the end and never come back. */
  readonly sleeps: boolean
}
/** Ways to make the engine collect. None is a documented promise. */
export enum Collect {
  /** A buffer that no engine can give. */
  Buffer = "impossible buffer",
  /** One more Wasm memory, while the page has no room for it. */
  Memory = "one more memory",
  /** Buffers of 256 MiB in all, never touched. */
  Churn = "many buffers",
}
const attempts: Record<Collect, () => void> = {
  [Collect.Buffer]: () => void new ArrayBuffer(2 ** 40),
  [Collect.Memory]: () => void new WebAssembly.Memory({ initial: 1, maximum: 1 }),
  [Collect.Churn]: () => {
    for (let i = 0; i < 16; i++) new ArrayBuffer(16 << 20)
  },
}
const TRIES = 40
const RETRY_MS = 25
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

/** Asks again until sleeping Workers have made room, for a second at most. */
function withRoom<T>(bell: Int32Array, make: () => T, count: () => void): T {
  for (let tries = 0; ; tries++) {
    try {
      return make()
    } catch (error) {
      if (!(error instanceof RangeError) || tries === TRIES) throw error
      count()
      Atomics.add(bell, 0, 1)
      Atomics.notify(bell, 0)
      Atomics.wait(bell, 1, 0, RETRY_MS)
    }
  }
}

function sleepForever(bell: Int32Array, collect: Collect | undefined): never {
  for (let seen = Atomics.load(bell, 0); ; seen = Atomics.load(bell, 0)) {
    Atomics.wait(bell, 0, seen)
    try {
      if (collect) attempts[collect]()
    } catch {}
  }
}

async function runAll({ kind, count, turnEvery, collect, bell, sleeps }: DeadRequest): Promise<void> {
  const shared = kind === Dead.Shared || kind === Dead.GivenShared
  const module = program(shared)
  const word = new Int32Array(bell)
  let starved = 0
  const fresh = () => new WebAssembly.Memory({ initial: PAGES, maximum: MAXIMUM, shared })
  const make = () => (collect ? withRoom(word, fresh, () => starved++) : fresh())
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
  self.postMessage({ done, failed, starved, p50: times[times.length >> 1], p95: times[Math.floor(times.length * 0.95)], worst: times.at(-1) })
  if (sleeps && turnEvery === 0) sleepForever(word, collect)
}
