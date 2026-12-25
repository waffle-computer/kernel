/** An application's page that starts runtimes on a disk where something may be wrong. A case calls it through `storePage`. */
import { images } from "../../../kernel/page/api/images.ts"
import type { StartMachine } from "../../../kernel/page/api/page.ts"
import { createRuntime } from "../../../kernel/page/api/start.ts"
import { startMachine } from "../../../kernel/page/own/machine.ts"
import type { Runtime } from "../../../runtime.ts"
import { Errno } from "../../../vfs/errno.ts"
import { type Files, ROOT_INO } from "../../kernel/core.ts"
import { type Deed, type Gate, type Order, PLACES, type Told, type Trouble } from "./trouble.ts"

/** The runtime's files are at the root of this site. */
const FILES = "/"
const DISK_WORKER = new URL("/disk-worker.js", location.href).href
const PAUSES = new Set<Trouble>(PLACES)
let trouble: Trouble | undefined
/** To the disk Worker that was started last, see `Gate`. */
let gate: Gate | undefined
let atGate = Promise.withResolvers<void>()
/** The runtime names its disk Worker by its address. Here it gets one of this test, because the page has another beside it. */
class TestWorker extends Worker {
  constructor(address: string | URL, options?: WorkerOptions) {
    const isDisk = String(address) === DISK_WORKER
    const own = trouble ? "/store-denied-worker.js" : "/store-disk-worker.js"
    super(isDisk ? own : address, { ...options, name: isDisk ? trouble : undefined })
    if (!isDisk || !trouble) return
    const { port1, port2 } = new MessageChannel()
    const room = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    this.postMessage({ gate: port2, room } satisfies Gate, [port2])
    gate = { gate: port1, room }
    port1.onmessage = () => atGate.resolve()
    // A start that hears of the clear tries again with another Worker, which stops nowhere.
    if (PAUSES.has(trouble)) trouble = undefined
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
const errnoName = (errno: number | undefined): string | undefined =>
  Object.entries(Errno).find(([, number]) => number === errno)?.[0]
/** Nothing when it went well. */
async function told(work: () => Promise<unknown>): Promise<Told | null> {
  try {
    await work()
    return null
  } catch (error) {
    const { name, errno, code = errnoName(errno), message } = error as Partial<Told>
    return { name: String(name), code, errno, message: String(message) }
  }
}
let runtime: Runtime | undefined
/** The runtime's own store. The page's calls cannot set the mode of a file yet. */
let store: Files | undefined
const start: StartMachine = async (...given) => {
  const machine = await startMachine(...given)
  store = machine.files
  return machine
}
const ops = {
  /** Without a volume, its files are in memory. */
  start(volume?: string, wrong?: Trouble): Promise<Told | null> {
    trouble = wrong
    atGate = Promise.withResolvers()
    // Tabs share these volumes, and each waits until the one before it has ended.
    const saved = { storage: "opfs", onBusy: "wait" } as const
    const filesystem = volume === undefined ? {} : { ...saved, name: volume }
    const started = createRuntime({ files: FILES, filesystem }, start)
    runtime = started
    return told(() => started.filesystem.ready())
  },
  /** Until the disk Worker has stopped where `start` was told, or has saved the last words on a disk that was full. */
  reached: (): Promise<void> => atGate.promise,
  async go(): Promise<void> {
    Atomics.store(gate!.room, 0, 1)
    gate!.gate.postMessage(undefined)
  },
  async stop(): Promise<Told | null> {
    return told(() => runtime!.dispose())
  },
  async write(path: string, text: string): Promise<void> {
    await runtime!.filesystem.writeFile(path, text)
  },
  async install(name: string, path: string): Promise<void> {
    const bytes = await (await fetch(`/${name}.wasm`)).bytes()
    await runtime!.filesystem.writeFile(path, bytes)
    await store!.patient(() => {
      store!.actFor(0, 0)
      return store!.chmod(ROOT_INO, path, 0o755)
    })
  },
  /** What the program writes to its standard output. */
  async run(path: string, ...args: string[]): Promise<string> {
    const { exit, stdout } = await runtime!.run(path, args)
    return `${new TextDecoder().decode(stdout.bytes)}${exit?.code === 0 ? "" : JSON.stringify(exit)}`
  },
  async remove(path: string): Promise<void> {
    await runtime!.filesystem.remove(path)
  },
  /** Null when there is no such file. */
  async read(path: string): Promise<string | null> {
    return (await runtime!.filesystem.readText(path)) ?? null
  },
  /** The page has no time for anything. */
  async busy(ms: number): Promise<void> {
    const end = performance.now() + ms
    while (performance.now() < end);
  },
  erase(volume: string, wrong?: Trouble): Promise<Told | null> {
    trouble = wrong
    return told(() => images.eraseCorrupt(volume, { files: FILES }))
  },
  order,
  /** Somebody waits for the volume's lock. */
  async isWaiting(volume: string): Promise<boolean> {
    const { pending = [] } = await navigator.locks.query()
    return pending.some(({ name }) => name === `volume:${volume}`)
  },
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
