/** The page: makes the shared memory, starts Workers when they are wanted, and ends them. */
import { buildOf, type Core, type CoreModules } from "../core-rust/core.ts"
import { diskLock } from "../files/src/shared/disk-watch.ts"
import { Head, type Layout } from "../files/src/shared/layout.ts"
import { SharedStore } from "../files/src/shared/shared-store.ts"
import { auditFiles } from "./audit.ts"
import { type Burial, takeForGood, Undertaker, whenReleased } from "./burial.ts"
import type { PartAnswer, PartRequest } from "./core/contract-worker.ts"
import type { DiskSetup } from "./disk-worker.ts"
import { Files } from "./files.ts"
import { type HostOptions, Wait } from "./host.ts"
import { Kernel } from "./kernel/kernel.ts"
import { DISK_OWNER, G, PAGE_OWNER } from "./kernel/layout.ts"
import { bufferOf, newMemory, plainMemory, storeLayout } from "./kernel/memory.ts"
import { GUEST_NAMES } from "./guest-names.ts"
import type { Compiled } from "./program.ts"
import type { SlotCounts } from "./slots.ts"
import { type StormPlan, storm } from "./storm.ts"
import { type ImageData, installImage, loadImage, type ProgramRow, SystemImage } from "./system-image.ts"
import type { FromWorker, ToWorker } from "./worker.ts"

export interface SystemOptions {
  /** The name of an OPFS volume. Without one, files are only in memory. */
  readonly volume?: string
  readonly checkpointAt?: number
  /** Longest sleep of the disk Worker without a break, 0 for no breaks. */
  readonly diskNapMs?: number
  /** How many Workers may run programs, and how many start at once. */
  readonly workers?: number
  readonly warm?: number
  readonly pages?: number
  readonly host?: Partial<HostOptions>
  /** Test programs to add to the released ones. */
  readonly guests?: readonly string[]
  /** Who answers the five calls. TypeScript, unless this says otherwise. */
  readonly core?: Core
  /** For a measurement: the tables are in no Wasm memory. */
  readonly plain?: boolean
  /** How a waiting program waits. With JSPI it suspends, unless this says otherwise. */
  readonly wait?: Wait
}
interface Remote {
  readonly worker: Worker
  /** Its number in the kernel. */
  readonly number: number
  readonly lockName: string
  /** Settled when it can take programs, or was ended before that. */
  readonly ready: Promise<void>
  settle(): void
}
interface Waiting {
  readonly number: number
  readonly resolve: (value: never) => void
  readonly reject: (error: Error) => void
  readonly onText?: (text: string) => void
}
const LOOK_MS = 250
/** Other sleeping Workers take their breaks as often. */
const DISK_NAP_MS = 100
const HOME = 0

async function bytesOf(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

const compiled = (name: string): Promise<WebAssembly.Module> => WebAssembly.compileStreaming(fetch(`/${name}.wasm`))
async function loadCore(core: Core): Promise<Omit<CoreModules, "tables">> {
  const [kernel, bridge] = await Promise.all([compiled(`core/${buildOf(core)}/kernel`), compiled(`core/${buildOf(core)}/bridge`)])
  return { kernel, bridge }
}

export class System {
  readonly kernel: Kernel
  readonly files: Files
  readonly remotes = new Map<number, Remote>()
  disk: Worker | undefined
  /** Settled when the disk Worker is gone and everybody has been told. */
  diskLost: Promise<void> | undefined
  readonly undertaker: Undertaker
  readonly wait: Wait
  /** Numbers of ended Workers that cannot be used again yet. */
  private readonly burying = new Set<number>()
  private readonly compiled: Compiled[] = []
  private readonly waiting = new Map<number, Waiting>()
  private nextId = 0
  private generation = 0
  private stopped = false
  private readonly run = `lab-${Math.random()}`

  private constructor(
    readonly memory: WebAssembly.Memory,
    readonly at: Layout,
    readonly image: ImageData,
    readonly options: SystemOptions,
    readonly core: CoreModules | undefined,
  ) {
    this.kernel = new Kernel(memory, at, PAGE_OWNER)
    this.files = new Files(bufferOf(memory), at, PAGE_OWNER + 1)
    this.files.lock.mayPark = this.kernel.mutex.mayPark = false
    this.undertaker = new Undertaker(this.kernel, this.files)
    this.wait = options.wait ?? ("Suspending" in WebAssembly ? Wait.SUSPEND : Wait.PARK)
    // Programs that park need a Worker each, and one Worker only starts them.
    if (this.wait === Wait.PARK) this.kernel.words[G.ProcessLimit] = this.limit - 1
  }

  static async boot(options: SystemOptions): Promise<System> {
    const { programs } = (await (await fetch("/programs/manifest.json")).json()) as { programs: ProgramRow[] }
    const guests = (options.guests ?? []).map((id): ProgramRow => ({ id, path: `/usr/bin/${id}`, aliases: [] }))
    const image = await loadImage(programs.concat(guests), (id) => bytesOf(options.guests?.includes(id) ? `/${id}.wasm` : `/programs/${id}.wasm`))
    const at = storeLayout(options.pages)
    const memory = options.plain ? plainMemory(at) : newMemory(at)
    const core = options.core ? { ...(await loadCore(options.core)), tables: memory } : undefined
    let disk: Worker | undefined
    if (options.volume) disk = await startDisk({ memory, at, name: options.volume, checkpointAt: options.checkpointAt, napMs: options.diskNapMs ?? DISK_NAP_MS })
    else SharedStore.format(bufferOf(memory), at, false)
    const system = new System(memory, at, image, options, core)
    system.disk = disk
    if (options.volume) system.diskLost = system.watchDisk(diskLock(options.volume))
    installImage(system.files, new SystemImage(image))
    await system.start(HOME)
    for (let number = 1; number < (options.warm ?? 1); number++) await system.start(number)
    void system.watch()
    return system
  }

  // Workers

  private get limit(): number {
    return this.options.workers ?? 1
  }
  private async watchDisk(lockName: string): Promise<void> {
    await whenReleased(lockName)
    if (!this.stopped) await this.undertaker.loseDisk(DISK_OWNER)
  }

  async start(number: number): Promise<void> {
    if (this.remotes.has(number) || this.burying.has(number)) throw new Error(`number ${number} is taken`)
    const worker = new Worker("/worker.js", { type: "module" })
    const lockName = `${this.run}-${number}-${++this.generation}`
    let settle = (): void => {}
    const ready = new Promise<void>((resolve) => (settle = resolve))
    const remote: Remote = { worker, number, lockName, ready, settle }
    this.remotes.set(number, remote)
    worker.onerror = (event) => {
      if (this.remotes.get(number) === remote) this.fail(new Error(`Worker ${number}: ${event.message}`), number)
    }
    worker.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if ("ready" in data) settle()
      else if ("compiled" in data) this.share(data.compiled, number)
      else this.receive(data)
    }
    this.send(remote, { setup: { memory: this.memory, at: this.at, image: this.image, number, lockName, options: { ...this.options.host, core: this.core }, known: this.compiled, wait: this.wait } })
    await remote.ready
  }
  private send({ worker }: Remote, message: ToWorker): void {
    worker.postMessage(message)
  }
  private share(compiled: Compiled, from: number): void {
    if (this.compiled.some(({ id }) => id === compiled.id)) return
    this.compiled.push(compiled)
    for (const remote of this.remotes.values()) {
      if (remote.number === from) continue
      this.send(remote, { compiled })
      // An idle Worker whose programs park sleeps, and reads its messages when it is woken.
      if (this.wait === Wait.PARK) this.kernel.wakeWorker(remote.number)
    }
  }
  /**
   * End a Worker and its programs, also one that is still starting. `mark` it first, or let it stop anywhere. Its
   * number is free again afterwards.
   */
  async kill(number: number, mark = true): Promise<Burial> {
    const remote = this.remotes.get(number)!
    const { worker, lockName } = remote
    this.remotes.delete(number)
    this.fail(new Error(`Worker ${number} was ended`), number)
    this.burying.add(number)
    remote.settle()
    try {
      if (mark) return await this.undertaker.condemn({ worker, number, gone: takeForGood(lockName) })
      worker.terminate()
      return await this.undertaker.find({ number, gone: takeForGood(lockName) })
    } finally {
      this.burying.delete(number)
    }
  }
  private freeNumber(): number {
    let number = 1
    while (this.remotes.has(number) || this.burying.has(number)) number++
    return number
  }
  /** Start another Worker whenever one was missing. */
  private async watch(): Promise<void> {
    const { words } = this.kernel
    let seen = 0
    while (!this.stopped) {
      const now = Atomics.load(words, G.Demand)
      if (now !== seen && this.remotes.size + this.burying.size < this.limit) {
        const number = this.freeNumber()
        await this.start(number)
        // It was ended before it could take anything, so somebody still needs one.
        if (!this.remotes.has(number)) continue
      }
      seen = now
      const waiting = Atomics.waitAsync(words, G.Demand, now)
      if (waiting.async) await Promise.race([waiting.value, new Promise((resolve) => setTimeout(resolve, LOOK_MS))])
    }
  }

  // Calls to a Worker

  private receive({ id, value, error, text }: { id: number; value?: unknown; error?: string; text?: string }): void {
    const waiting = this.waiting.get(id)
    if (!waiting) return
    if (text !== undefined) return waiting.onText?.(text)
    this.waiting.delete(id)
    if (error === undefined) waiting.resolve(value as never)
    else waiting.reject(new Error(error))
  }
  private fail(error: Error, number: number): void {
    for (const [id, waiting] of Array.from(this.waiting)) {
      if (waiting.number !== number) continue
      this.waiting.delete(id)
      waiting.reject(error)
    }
  }
  call<T>(op: string, args: readonly unknown[], onText?: (text: string) => void, number = HOME): Promise<T> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { number, resolve, reject, onText })
      this.send(this.remotes.get(number)!, { id, op, args })
    })
  }

  /** What is wrong with the tables, looked at while nobody changes them. */
  async audit(): Promise<string[]> {
    return (await this.kernel.auditLive()).concat(auditFiles(this.kernel, this.files))
  }
  whereabouts(): string {
    const { w } = this.files
    const heads = ["LOCK", "DISK_WAKE", "DISK_IDLE", "SYNC_WANT", "SYNC_DONE", "COMMITS"] as const
    return this.kernel.describe().concat(heads.map((name) => `${name} ${w[Head[name]]}`)).join("\n")
  }
  /** Give everything up. */
  async stop(): Promise<void> {
    this.stopped = true
    this.kernel.dismissAll()
    for (const { worker } of this.remotes.values()) worker.terminate()
    this.disk?.terminate()
  }
  diskNumbers(): Record<string, number> {
    const w = this.files.w
    return { commits: w[Head.COMMITS]!, logBytes: w[Head.LOG_BYTES]!, writeUs: w[Head.WRITE_US]!, flushUs: w[Head.FLUSH_US]!, pagesOut: w[Head.PAGES_OUT]!, pagesIn: w[Head.PAGES_IN]!, checkpoints: w[Head.CHECKPOINTS]! }
  }
}

async function startDisk(setup: DiskSetup): Promise<Worker> {
  const worker = new Worker("/disk-worker.js", { type: "module" })
  await new Promise<void>((resolve, reject) => {
    worker.onmessage = ({ data: { error } }: MessageEvent<{ error?: string }>) => {
      if (error === undefined) return resolve()
      // Its Web Lock is free only when it is gone, and that is what everybody is told by.
      worker.terminate()
      console.error("disk Worker:", error)
      reject(new Error(error))
    }
    worker.onerror = (event) => reject(new Error(event.message))
    worker.postMessage(setup)
  })
  return worker
}

let system: System | undefined
let printed = ""
const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  async boot(options: SystemOptions = {}) {
    await system?.stop()
    system = undefined
    const started = performance.now()
    system = await System.boot({ guests: GUEST_NAMES, ...options })
    return performance.now() - started
  },
  async disk() {
    return system!.diskNumbers()
  },
  async workers() {
    return system!.remotes.size
  },
  async kill(number: number, mark: boolean) {
    return system!.kill(number, mark)
  },
  async start(number: number) {
    return system!.start(number)
  },
  /** What the Workers found in kept instances, with the option `checked`, and how many they kept. */
  async leftovers() {
    const all = await Promise.all(Array.from(system!.remotes.keys(), (number) => system!.call<SlotCounts>("memories", [], undefined, number)))
    const sum = (what: "made" | "reused" | "dropped" | "checked"): number => all.reduce((total, counts) => total + counts[what], 0)
    return { made: sum("made"), reused: sum("reused"), dropped: sum("dropped"), checked: sum("checked"), wrong: all.flatMap(({ wrong }) => wrong) }
  },
  /** Where every Worker is, for one that does not answer. */
  async whereabouts() {
    return system!.whereabouts()
  },
  async pageAudit() {
    return system!.audit()
  },
  async storm(plan: StormPlan) {
    return storm(system!, plan)
  },
  /** Run a script on the driver without waiting for it, and keep what it prints for `printed`. */
  async begin(script: string) {
    printed = ""
    void system!.call<{ status: number; err: string }>("stream", [["-c", script], "/work"], (text) => (printed += text)).then(
      ({ status, err }) => (printed += `status ${status} ${err}`),
      (error: unknown) => (printed += String(error)),
    )
  },
  async printed() {
    return printed
  },
  /** One part of the contract test for a version of the calls in `core/`. */
  async contract(version: string, part: string) {
    const worker = new Worker("/contract-worker.js", { type: "module" })
    const request: PartRequest = { version, part }
    const answer = await new Promise<PartAnswer>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<PartAnswer>) => resolve(data)
      worker.onerror = (event) => reject(new Error(event.message))
      worker.postMessage(request)
    })
    worker.terminate()
    if ("error" in answer) throw new Error(answer.error)
    return answer
  },
  /** End the disk Worker in the middle of whatever it does. */
  async killDisk() {
    system!.disk!.terminate()
    await system!.diskLost
  },
}
Object.assign(globalThis, {
  lab: (op: string, ...args: unknown[]): Promise<unknown> => (ops[op] ? ops[op](...(args as never[])) : system!.call(op, args)),
})
