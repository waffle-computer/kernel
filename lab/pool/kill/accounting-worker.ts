// A pool Worker that also knows which Wasm memories are really alive, whatever the host writes down.
import { W, WORKER_BASE } from "../kernel/layout.ts"
import type { Setup } from "../shell/worker.ts"
import "../shell/worker.ts"

export const CHANNEL = "live-pages"
export interface Answer {
  readonly worker: number
  readonly pages: number
}
/** The engine call a Worker is in, written to an unused word of its row. A hang shows who never came back. */
export const PHASE = 15
export enum Phase {
  Running = 0,
  MakesMemory = 1,
  MakesInstance = 2,
  Sleeps = 3,
}
const PAGE = 65536
const DEEP = 3000
/** Overwrites the stack that programs ran on. JavaScriptCore takes every old word there for a reference. */
const overwriteStack = (depth: number): number => (depth === 0 ? 0 : overwriteStack(depth - 1) + 1)
const made: WeakRef<WebAssembly.Memory>[] = []
const { Memory, Instance } = WebAssembly

if (typeof document === "undefined" && !Bun.isMainThread) {
  let row: Int32Array | undefined
  const during = <T>(phase: Phase, call: () => T): T => {
    if (row) Atomics.store(row, PHASE, phase)
    try {
      return call()
    } finally {
      if (row) Atomics.store(row, PHASE, Phase.Running)
    }
  }
  const { wait } = Atomics
  Atomics.wait = ((...args: Parameters<typeof wait>) => during(Phase.Sleeps, () => wait(...args))) as typeof wait
  WebAssembly.Memory = new Proxy(Memory, {
    construct(target, args) {
      const memory = during(Phase.MakesMemory, () => Reflect.construct(target, args) as WebAssembly.Memory)
      made.push(new WeakRef(memory))
      return memory
    },
  })
  WebAssembly.Instance = new Proxy(Instance, {
    construct(target, args) {
      const instance = during(Phase.MakesInstance, () => Reflect.construct(target, args) as WebAssembly.Instance)
      const own = instance.exports.memory
      if (own instanceof Memory && !made.some((ref) => ref.deref() === own)) made.push(new WeakRef(own))
      return instance
    },
  })
  let worker = -1
  self.addEventListener("message", (event) => {
    const { data } = event as MessageEvent<Setup>
    worker = data.worker
    row = new Int32Array(data.shared, (WORKER_BASE + worker * W.WORDS) * Int32Array.BYTES_PER_ELEMENT, W.WORDS)
  })
  const channel = new BroadcastChannel(CHANNEL)
  channel.onmessage = async (event) => {
    if (event.data !== "count") return
    // A WeakRef holds its target until the turn that made or read it is over.
    for (let round = 0; round < 3; round++) {
      await Bun.sleep(1)
      overwriteStack(DEEP)
      Bun.gc(true)
    }
    let pages = 0
    for (const ref of made) pages += (ref.deref()?.buffer.byteLength ?? 0) / PAGE
    channel.postMessage({ worker, pages } satisfies Answer)
  }
}
