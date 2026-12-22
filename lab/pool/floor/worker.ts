// Two Workers, a parent and a child. The parent wakes the parked child, the child does a payload,
// and wakes the parent. Each direction can use a different way to wait.
export enum Way {
  Block = "block", // Atomics.wait
  Spin = "spin", // a short spin, then Atomics.wait
  Async = "async", // Atomics.waitAsync
  Message = "message", // postMessage
}
export enum Payload {
  None = "none",
  Tiny = "tiny",
  Clear = "clear",
  Dash = "dash",
  Fork = "fork",
  ForkTransfer = "fork-transfer",
}
export interface Case {
  readonly down: Way
  readonly up: Way
  readonly payload: Payload
  readonly count: number
  readonly gapMs?: number
}
export interface Setup {
  readonly role: "parent" | "child"
  readonly shared: SharedArrayBuffer
  readonly port: MessagePort
  readonly modules: Record<string, WebAssembly.Module>
}

const PARENT = 0
const CHILD = 32
const PAGES_HELD = 64
const HEADER_BYTES = 4096
const PAGE = 4096
const SPINS = 4000
const WARMUP = 40
const DASH_PAGES = (130 * 65536) / PAGE
/** 14 pages: libc data, the arena and the top of the stack, as the fork report measured. */
const LIVE = Array.from({ length: 14 }, (_, i) => 2042 + i)

let setup: Setup
let words: Int32Array
let arrived = 0
let transferred: ArrayBuffer | undefined
let wakeMessage: (() => void) | undefined
let nextCase: ((value: Case) => void) | undefined
let ready: (() => void) | undefined

class Exit extends Error {}
const exit = () => {
  throw new Exit()
}

const importsOf = new Map<WebAssembly.Module, WebAssembly.Imports>()
function stubs(module: WebAssembly.Module): WebAssembly.Imports {
  const known = importsOf.get(module)
  if (known) return known
  const made: Record<string, Record<string, WebAssembly.ImportValue>> = {}
  for (const { module: from, name } of WebAssembly.Module.imports(module)) (made[from] ??= {})[name] = exit
  importsOf.set(module, made)
  return made
}

function runProgram(name: string): void {
  const module = setup.modules[name]!
  const instance = new WebAssembly.Instance(module, stubs(module))
  try {
    ;(instance.exports._start as () => void)()
  } catch (error) {
    if (!(error instanceof Exit)) throw error
  }
}

let dash: { memory: WebAssembly.Memory; next: (page: number, end: number) => number } | undefined
function shell() {
  if (dash) return dash
  const module = setup.modules.dash!
  const instance = new WebAssembly.Instance(module, stubs(module))
  const memory = instance.exports.memory as WebAssembly.Memory
  for (const page of LIVE) new Uint8Array(memory.buffer, page * PAGE, PAGE).fill(page & 255 || 1)
  const scanner = new WebAssembly.Instance(setup.modules.scan!, { env: { memory } })
  dash = { memory, next: scanner.exports.next as (page: number, end: number) => number }
  return dash
}

/** Writes [count, page numbers] and the page bytes. */
function snapshot(target: ArrayBufferLike): number {
  const { memory, next } = shell()
  const end = memory.buffer.byteLength / PAGE
  const index = new Int32Array(target, 0, PAGES_HELD)
  const out = new Uint8Array(target)
  const source = new Uint8Array(memory.buffer)
  let count = 0
  for (let page = next(0, end); page < end; page = next(page + 1, end)) {
    index[1 + count] = page
    out.set(source.subarray(page * PAGE, (page + 1) * PAGE), HEADER_BYTES + count * PAGE)
    count++
  }
  index[0] = count
  return count
}

function restore(source: ArrayBufferLike): void {
  const module = setup.modules.dash!
  const instance = new WebAssembly.Instance(module, stubs(module))
  const target = new Uint8Array((instance.exports.memory as WebAssembly.Memory).buffer)
  const index = new Int32Array(source, 0, PAGES_HELD)
  const from = new Uint8Array(source)
  for (let i = 0; i < index[0]!; i++)
    target.set(
      from.subarray(HEADER_BYTES + i * PAGE, HEADER_BYTES + (i + 1) * PAGE),
      index[1 + i]! * PAGE,
    )
  if (target[LIVE[3]! * PAGE + 5] !== (LIVE[3]! & 255)) throw new Error("snapshot lost")
}

let snapshotBuffer: SharedArrayBuffer

function childWork(payload: Payload): void {
  if (payload === Payload.None) return
  if (payload === Payload.Tiny) return runProgram("tiny")
  if (payload === Payload.Clear) return runProgram("clear")
  if (payload === Payload.Dash) return runProgram("dash")
  if (payload === Payload.Fork) return restore(snapshotBuffer)
  restore(transferred!)
}

function post(way: Way, word: number, value: number, buffer?: ArrayBuffer): void {
  Atomics.store(words, word, value)
  if (way === Way.Message) {
    if (buffer) setup.port.postMessage(buffer, [buffer])
    else setup.port.postMessage(0)
    return
  }
  Atomics.notify(words, word)
}

function park(way: Way, word: number, seen: number): Promise<void> | undefined {
  if (way === Way.Spin)
    for (let i = 0; i < SPINS; i++) if (Atomics.load(words, word) !== seen) return
  if (way === Way.Block || way === Way.Spin) {
    while (Atomics.load(words, word) === seen) Atomics.wait(words, word, seen)
    return
  }
  if (way === Way.Async) return parkAsync(word, seen)
  if (arrived > 0) {
    arrived--
    return
  }
  return new Promise((resolve) => {
    wakeMessage = resolve
  })
}

async function parkAsync(word: number, seen: number): Promise<void> {
  while (Atomics.load(words, word) === seen) {
    const waiting = Atomics.waitAsync(words, word, seen)
    if (waiting.async) await waiting.value
  }
}

function onMessage(event: MessageEvent): void {
  const { data } = event
  if (data === "ready") return ready!()
  if (typeof data === "object" && "down" in data) return nextCase!(data)
  if (data instanceof ArrayBuffer) transferred = data
  if (!wakeMessage) {
    arrived++
    return
  }
  const wake = wakeMessage
  wakeMessage = undefined
  wake()
}

async function childLoop(): Promise<never> {
  let next = new Promise<Case>((resolve) => (nextCase = resolve))
  for (;;) {
    const work = await next
    next = new Promise((resolve) => (nextCase = resolve))
    childWork(work.payload === Payload.Fork || work.payload === Payload.ForkTransfer ? Payload.None : work.payload)
    let seen = Atomics.load(words, CHILD)
    setup.port.postMessage("ready")
    for (let i = 0; i < work.count + WARMUP; i++) {
      const parked = park(work.down, CHILD, seen)
      if (parked) await parked
      seen = Atomics.load(words, CHILD)
      childWork(work.payload)
      post(work.up, PARENT, i + 1)
    }
  }
}

async function parentCase(work: Case) {
  Atomics.store(words, PARENT, 0)
  const isReady = new Promise<void>((resolve) => (ready = resolve))
  setup.port.postMessage(work)
  await isReady
  const base = Atomics.load(words, CHILD)
  const samples: number[] = []
  const pause = new Int32Array(new SharedArrayBuffer(4))
  let batchStart = 0
  for (let i = 0; i < work.count + WARMUP; i++) {
    if (work.gapMs) Atomics.wait(pause, 0, 0, work.gapMs)
    if (i === WARMUP) batchStart = performance.now()
    const start = performance.now()
    let buffer: ArrayBuffer | undefined
    if (work.payload === Payload.Fork) snapshot(snapshotBuffer)
    if (work.payload === Payload.ForkTransfer) {
      buffer = new ArrayBuffer(HEADER_BYTES + LIVE.length * PAGE)
      snapshot(buffer)
    }
    post(work.down, CHILD, base + i + 1, buffer)
    const parked = park(work.up, PARENT, i)
    if (parked) await parked
    if (i >= WARMUP) samples.push(performance.now() - start)
  }
  const meanMs = (performance.now() - batchStart) / work.count
  return { ...work, meanMs: work.gapMs ? undefined : meanMs, samples }
}

/** Single-Worker costs, timed as batches because clocks are coarse. */
function pieces() {
  const batch = (name: string, count: number, run: () => void) => {
    for (let i = 0; i < 30; i++) run()
    const rounds: number[] = []
    for (let round = 0; round < 10; round++) {
      const start = performance.now()
      for (let i = 0; i < count; i++) run()
      rounds.push((performance.now() - start) / count)
    }
    return { name, count: count * 10, rounds }
  }
  const { memory, next } = shell()
  const words32 = new Int32Array(memory.buffer)
  const end = DASH_PAGES
  const dashModule = setup.modules.dash!
  const clearModule = setup.modules.clear!
  const plain = new ArrayBuffer(HEADER_BYTES + PAGES_HELD * PAGE)
  return [
    batch("scan 8.1 MiB, wasm simd", 50, () => {
      let found = 0
      for (let page = next(0, end); page < end; page = next(page + 1, end)) found++
      if (found !== LIVE.length) throw new Error(`found ${found}`)
    }),
    batch("scan 8.1 MiB, js int32", 5, () => {
      let any = 0
      for (let i = 0; i < words32.length; i += 8)
        if (words32[i]! | words32[i + 1]! | words32[i + 2]! | words32[i + 3]! | words32[i + 4]! | words32[i + 5]! | words32[i + 6]! | words32[i + 7]!)
          any++
      if (!any) throw new Error("empty")
    }),
    batch("scan top 256 KiB, wasm simd", 200, () => {
      let found = 0
      for (let page = next(end - 64, end); page < end; page = next(page + 1, end)) found++
      if (found !== LIVE.length) throw new Error(`found ${found}`)
    }),
    batch("snapshot into shared memory", 50, () => void snapshot(snapshotBuffer)),
    batch("snapshot into ArrayBuffer", 50, () => void snapshot(plain)),
    batch("instantiate tiny", 50, () => void new WebAssembly.Instance(setup.modules.tiny!, stubs(setup.modules.tiny!))),
    batch("instantiate clear", 50, () => void new WebAssembly.Instance(clearModule, stubs(clearModule))),
    batch("instantiate dash", 50, () => void new WebAssembly.Instance(dashModule, stubs(dashModule))),
    batch("instantiate dash and restore 14 pages", 50, () => restore(snapshotBuffer)),
    batch("Atomics.notify, nobody waits", 5000, () => void Atomics.notify(words, 16)),
    batch("Atomics.compareExchange", 5000, () => void Atomics.compareExchange(words, 16, 0, 0)),
  ]
}

self.onmessage = async (event: MessageEvent) => {
  const { data } = event
  if (data.role) {
    setup = data
    words = new Int32Array(setup.shared, 0, 1024)
    snapshotBuffer = data.snapshot
    setup.port.onmessage = onMessage
    if (setup.role === "child") void childLoop()
    self.postMessage("up")
    return
  }
  if (data === "pieces") return self.postMessage(pieces())
  self.postMessage(await parentCase(data))
}
