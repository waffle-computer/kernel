/** An application's page that starts runtimes on a disk where something may be wrong. A case calls it through `storePage`. */
import { images } from "../../../kernel/page/api/images.ts"
import type { KernelRuntime } from "../../../kernel/page/api/page.ts"
import { createRuntime } from "../../../kernel/page/api/start.ts"
import type { Deed, Order, Told, Trouble } from "./trouble.ts"

const DISK_WORKER = "/disk-worker.js"
let trouble: Trouble | undefined
/** The runtime names its disk Worker by its address. Here it gets one of this test, because the page has another beside it. */
class TestWorker extends Worker {
  constructor(address: string | URL, options?: WorkerOptions) {
    const isDisk = String(address) === DISK_WORKER
    const own = trouble ? "/store-denied-worker.js" : "/store-disk-worker.js"
    super(isDisk ? own : address, { ...options, name: isDisk ? trouble : undefined })
  }
}
globalThis.Worker = TestWorker

const files = new Worker("/store-file-worker.js", { type: "module" })
interface Answer {
  readonly value?: unknown
  readonly error?: string
}
async function order(deed: Deed, volume: string): Promise<unknown> {
  const { port1, port2 } = new MessageChannel()
  const answered = new Promise<Answer>((resolve) => (port1.onmessage = ({ data }) => resolve(data)))
  files.postMessage({ deed, volume } satisfies Order, [port2])
  const { value, error } = await answered
  port1.close()
  if (error) throw new Error(error)
  return value
}
/** Nothing when it went well. */
async function told(work: () => Promise<unknown>): Promise<Told | null> {
  try {
    await work()
    return null
  } catch (error) {
    const { name, code, errno, message } = error as Partial<Told>
    return { name: String(name), code, errno, message: String(message) }
  }
}
let runtime: KernelRuntime | undefined
const ops = {
  /** Without a volume, its files are in memory. */
  start(volume?: string, wrong?: Trouble): Promise<Told | null> {
    trouble = wrong
    const filesystem = volume === undefined ? {} : { storage: "opfs", name: volume } as const
    const started = createRuntime({ filesystem })
    runtime = started
    return told(() => started.filesystem.ready())
  },
  async stop(): Promise<Told | null> {
    return told(() => runtime!.dispose())
  },
  async write(path: string, text: string): Promise<void> {
    await runtime!.filesystem.writeFile(path, text)
  },
  /** Null when there is no such file. */
  async read(path: string): Promise<string | null> {
    return (await runtime!.filesystem.readText(path)) ?? null
  },
  erase(volume: string, wrong?: Trouble): Promise<Told | null> {
    trouble = wrong
    return told(() => images.eraseCorrupt(volume))
  },
  order,
  /** The Web Locks about volumes that somebody has or waits for. */
  async locks(): Promise<string[]> {
    const { held = [], pending = [] } = await navigator.locks.query()
    return held
      .concat(pending)
      .map(({ name }) => String(name))
      .filter((name) => name.startsWith("volume:"))
  },
}
export type StoreOps = typeof ops
Object.assign(globalThis, {
  storePage: (op: keyof StoreOps, ...args: unknown[]): Promise<unknown> =>
    (ops[op] as (...given: unknown[]) => Promise<unknown>)(...args),
})
