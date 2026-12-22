import { Part, type PartOrder } from "./parts-worker.ts"

const SHARED_BYTES = 16
const STOP = 3
const SMALL = 4096
const LARGE = 1 << 20
type Found = Record<string, unknown>

class Helper {
  private readonly worker = new Worker("/parts-worker.js", { type: "module" })
  private readonly heard = new Map<string, PromiseWithResolvers<unknown>>()
  constructor(order: PartOrder) {
    for (const key of ["ready", "done"]) this.heard.set(key, Promise.withResolvers())
    for (const { promise } of this.heard.values()) promise.catch(() => undefined)
    const fail = (message: string): void => { for (const { reject } of this.heard.values()) reject(new Error(message)) }
    this.worker.onerror = (e) => fail(e.message)
    this.worker.onmessage = ({ data }: MessageEvent<Found>) => {
      if (data.error) return fail(String(data.error))
      for (const [key, value] of Object.entries(data)) this.heard.get(key)?.resolve(value)
    }
    this.worker.postMessage(order)
  }
  wait(key: "ready" | "done"): Promise<unknown> {
    return this.heard.get(key)!.promise
  }
  end(): void {
    this.worker.terminate()
  }
}

/** One way to commit, with another Worker that helps or reads meanwhile, if there is one. */
async function measure(order: Omit<PartOrder, "shared" | "part">, other?: Omit<PartOrder, "shared">): Promise<Found> {
  const shared = new SharedArrayBuffer(SHARED_BYTES)
  const helper = other ? new Helper({ ...other, shared }) : undefined
  if (order.isSplit) await helper!.wait("ready")
  const main = new Helper({ ...order, part: Part.COMMIT, shared })
  try {
    const found = (await main.wait("done")) as Found
    const w = new Int32Array(shared)
    Atomics.store(w, STOP, 1)
    Atomics.notify(w, STOP)
    return helper ? { ...found, other: await helper.wait("done") } : found
  } finally {
    main.end()
    helper?.end()
  }
}

;(globalThis as unknown as { lab: unknown }).lab = async ({ rounds = 40, turns = 3 }: { rounds?: number; turns?: number }) => {
  const out: Found = {}
  const isChromium = "userAgentData" in navigator
  for (let turn = 0; turn < turns; turn++) {
    for (const [size, contents] of [["4 KiB", SMALL], ["1 MiB", LARGE]] as const) {
      const base = { contents, rounds }
      out[`${size}, one file, ${turn}`] = await measure({ ...base, names: ["one"] })
      out[`${size}, two files one after another, ${turn}`] = await measure({ ...base, names: ["one", "two"] })
      out[`${size}, two files at once, ${turn}`] = await measure({ ...base, names: ["one"], isSplit: true }, { ...base, part: Part.HELP, names: ["two"] })
    }
    if (!isChromium) continue
    const base = { contents: LARGE, rounds, names: ["one"], isUnsafe: true }
    // Both open it before the first commit, or one of them would wait for the other to end.
    out[`1 MiB, one file and a second Worker that reads it, ${turn}`] = await measure(base, { ...base, part: Part.READ })
  }
  const shared = new SharedArrayBuffer(SHARED_BYTES)
  const many = new Helper({ part: Part.OPEN, shared, names: Array.from({ length: 32 }, (_, i) => `many-${i}`), contents: 0, rounds: 0 })
  out["open 32 new files"] = await many.wait("done")
  many.end()
  const again = new Helper({ part: Part.OPEN, shared, names: Array.from({ length: 32 }, (_, i) => `many-${i}`), contents: 0, rounds: 0 })
  out["open them again"] = await again.wait("done")
  again.end()
  return out
}
