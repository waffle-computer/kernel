/** The page: makes the shared memory, starts Workers when they are wanted, and ends them. */
import { fileState, letGo } from "../../store/disk/disk-hold.ts"
import {
  isSaved,
  FileState,
  Head,
  SharedStore,
  auditFiles,
  Files,
  type BellOf,
  Kernel,
  DISK_OWNER,
  G,
  HOME,
  NONE,
  P,
  PAGE_OWNER,
  type KernelLayout,
  kernelLayout,
  newMemory,
  type Sizes,
  MEMORY_PLACES,
} from "../core.ts"
import { lifeLock, watchSite } from "../../store/disk/disk-watch.ts"
import { makeBell } from "../lane/layout.ts"
import { LANES, Runners } from "../lane/runners.ts"
import type { FromLaneWorker, ToLaneWorker } from "../lane/worker.ts"
import { type KnownMemory, makeMemory, MOST_PAGES } from "../worker/shared-images.ts"
import { KeptLock, type Locks, whenReleased } from "../../store/disk/web-locks.ts"
import { type Burial, Undertaker } from "./burial.ts"
import type { PartAnswer, PartRequest } from "../../../../lab/combined/core/contract-worker.ts"
import type { DiskSetup, FromDisk } from "./disk-worker.ts"
import { type HostOptions, Wait } from "../worker/host.ts"
import { pageKey } from "../../../../lab/isolation/page-key.ts"
import { Pending, type Supplier } from "../late/pending.ts"
import { GUEST_NAMES } from "../../tests/kernel/guest-names.ts"
import type { Compiled } from "../worker/program.ts"
import type { SlotCounts } from "../worker/slots.ts"
import { type StormPlan, storm } from "../../../../lab/combined/storm.ts"
import { SuspendableLocks } from "../../../../lab/combined/suspendable-locks.ts"
import {
  type ImageData,
  installImage,
  loadImage,
  type ProgramRow,
  SystemImage,
} from "../late/system-image.ts"
import type { ToWorker } from "../worker/worker.ts"
import { whenOver } from "./over.ts"
import { changeOrLook } from "../events/page-waits.ts"

export interface SystemOptions extends Sizes {
  /** The name of an OPFS volume. Without one, files are only in memory. */
  readonly volume?: string
  readonly checkpointAt?: number
  /**
   * Gives a disk Worker that has mounted the volume, and that touched the tables only after it saw `setup.pageLock` taken.
   * Whoever gives it watches the site too, and ends the Worker.
   * Without it, one is started that waits for the volume by itself.
   */
  readonly startDisk?: (setup: DiskSetup) => Promise<Worker>
  /**
   * How many Workers may run programs, and how many start at once. Without the first it is `mostWorkers`. One is enough
   * to begin with: another is added when programs compute side by side, and ends when it has rested for `restMs`.
   */
  readonly workers?: number
  readonly warm?: number
  readonly restMs?: number
  /** Pages of files in memory, as in `/tmp`, that the disk Worker keeps when the cache has no room for them. */
  readonly memoryPlaces?: number
  readonly host?: Partial<HostOptions>
  /** Shared memories for programs with threads that are made before one asks. */
  readonly memories?: number
  /** Workers for programs in `host.lanes` that are started before one is wanted. */
  readonly runners?: number
  /** Tries before an end of a lane goes to sleep. */
  readonly laneSpins?: number
  /** Test programs to add to the released ones. */
  readonly guests?: readonly string[]
  /** How a waiting program waits. With JSPI it suspends, unless this says otherwise. */
  readonly wait?: Wait
  /** Brings files and names that programs want and that are not there yet. */
  readonly supplier?: Supplier
  /** The page's Web Locks. A test takes them away as a browser may. */
  readonly locks?: Locks
  /** No Worker can be started any more, see `NeedsReload`. Programs go on in those that there are. */
  readonly onNeedsReload?: (error: NeedsReload) => void
}
/**
 * In Chromium, Workers that a page starts after the site's data was cleared have other Web Locks than the page. It
 * could not tell whether they live, and take the number and the memory of a running one.
 */
export class NeedsReload extends Error {
  constructor() {
    super("The site's data was cleared, so this page needs a reload before it can start anything.")
  }
}
/** A Worker did not find the page's lock. Throws, unless the page had lost it for a moment and has it again. */
async function excuse(lock: KeptLock, changesBefore: number): Promise<void> {
  if (!(await lock.wasAway(changesBefore))) throw new NeedsReload()
  await lock.held
}
interface Remote {
  readonly worker: Worker
  /** Its number in the kernel. */
  readonly number: number
  readonly lockName: string
  /** Settled when it can take programs, or was ended before that. False when it has other Web Locks than the page. */
  readonly ready: Promise<boolean>
  settle(seesPage: boolean): void
  /** It can take programs. */
  works: boolean
  /** The stamp of its last rest, and when the page first saw that one. */
  rest: { readonly stamp: number; readonly since: number }
}
const NEVER_RESTED = { stamp: NONE, since: 0 }
interface Waiting {
  readonly number: number
  readonly resolve: (value: never) => void
  readonly reject: (error: Error) => void
  readonly onText?: (text: string) => void
}
const LOOK_MS = 250
/** The Worker that answers lanes ends what was killed at once. When it has not after so many looks, it never will. */
const DEAF_LOOKS = 20
/** Giving a system up waits this long at most until its files are saved, which usually takes one flush. */
const LAST_SAVE_MS = 5000
const SAVE_LOOK_MS = 2
/** A command that follows soon still finds the Workers that the last one needed. */
const REST_MS = 10_000
/** More have not made anything faster: programs then share the caches and the memory of the computer. */
const MOST_WORKERS = 8
export const mostWorkers = (): number => Math.min(MOST_WORKERS, navigator.hardwareConcurrency || 1)
const FIRST_PAGES = 33
const GIVEN_UP = "this system was given up"
/** No start of a Worker, see `W.Birth`. */
const NO_BIRTH = 0

const copiesOf = ({ companions = [] }: Compiled): number => companions.length
async function bytesOf(url: string): Promise<Uint8Array> {
  const response = await fetch(url)
  if (!response.ok) throw new Error(`GET ${url}: ${response.status}`)
  return new Uint8Array(await response.arrayBuffer())
}

export class System {
  readonly kernel: Kernel
  readonly files: Files
  readonly remotes = new Map<number, Remote>()
  /** Settled when the disk Worker is gone and everybody has been told. */
  diskLost: Promise<void> | undefined
  readonly undertaker: Undertaker
  readonly pending: Pending
  readonly wait: Wait
  readonly locks: Locks
  /** How long each Worker took to start that the queue asked for. */
  readonly added: number[] = []
  /** Workers that the queue asked for and that are starting. */
  private starting = 0
  /** No Worker can be started any more. */
  private isFull = false
  /** Numbers of ended Workers that cannot be used again yet. */
  private readonly burying = new Set<number>()
  private readonly compiled: Compiled[] = []
  private readonly memories: KnownMemory[] = []
  readonly runners: Runners | undefined
  private readonly waiting = new Map<number, Waiting>()
  private nextId = 0
  private generation = 0
  private stopped = false
  private stopping: Promise<boolean> | undefined
  /** A program behind a lane that was killed, how often the page has seen it since, and when last. */
  private dying = { pid: NONE, looks: 0, at: 0 }
  private readonly ended = new AbortController()

  private constructor(
    readonly memory: SharedArrayBuffer,
    readonly at: KernelLayout,
    readonly image: ImageData,
    readonly options: SystemOptions,
    private readonly pageLock: KeptLock,
    readonly disk: Worker | undefined,
    readonly bell: BellOf | undefined,
  ) {
    this.kernel = new Kernel(memory, at, PAGE_OWNER, bell)
    if (bell) this.runners = new Runners(bell, options.runners ?? 1, options.laneSpins)
    this.files = new Files(memory, at, PAGE_OWNER + 1)
    this.files.lock.mayPark = this.kernel.mutex.mayPark = false
    this.undertaker = new Undertaker(this.kernel, this.files)
    this.pending = new Pending(
      this.kernel,
      this.files,
      options.supplier ?? {},
      (ino, source, bytes) => this.call("fillPending", [ino, source, bytes]),
    )
    this.wait = options.wait ?? ("Suspending" in WebAssembly ? Wait.SUSPEND : Wait.PARK)
    this.locks = options.locks ?? navigator.locks
    // Programs that park need a Worker each, and one Worker only starts them.
    if (this.wait === Wait.PARK) this.kernel.words[G.ProcessLimit] = this.limit - 1
  }

  static async boot(options: SystemOptions): Promise<System> {
    const { programs } = (await (await fetch("/programs/manifest.json")).json()) as {
      programs: ProgramRow[]
    }
    const guests = (options.guests ?? []).map((id): ProgramRow => ({
      id,
      path: `/usr/bin/${id}`,
      aliases: [],
    }))
    const image = await loadImage(programs.concat(guests), (id) =>
      bytesOf(options.guests?.includes(id) ? `/${id}.wasm` : `/programs/${id}.wasm`),
    )
    const at = kernelLayout(options)
    const memory = newMemory(at)
    const pageLock = new KeptLock(options.locks ?? navigator.locks, `lab-${Math.random()}`)
    let system: System | undefined
    try {
      await pageLock.held
      const bell = options.host?.lanes?.length
        ? { worker: LANES, words: new Int32Array(makeBell()) }
        : undefined
      const disk = await openFiles(memory, at, options, pageLock, bell)
      system = new System(memory, at, image, options, pageLock, disk, bell)
      await system.open()
    } catch (error) {
      await system?.stop()
      pageLock.release()
      throw error
    }
    void system.watch()
    return system
  }
  private async open(): Promise<void> {
    const { volume, warm = 1 } = this.options
    if (volume) {
      this.diskLost = this.watchDisk(lifeLock(this.pageLock.name))
      if (!this.options.startDisk)
        void watchSite(this.files.w, this.ended.signal).catch((error: unknown) =>
          console.error("no sign when the site is cleared:", error),
        )
    }
    const most = this.options.host?.mostPages ?? MOST_PAGES
    for (let count = this.options.memories ?? 1; count > 0; count--) {
      const number = await this.kernel.whenTaken(() => this.kernel.addMemory(NONE, most))
      this.memories.push({ number, memory: makeMemory(FIRST_PAGES, most) })
    }
    await installImage(this.files, new SystemImage(this.image))
    await this.start(HOME)
    if (this.runners) await this.start(LANES)
    for (let number = 1; number < warm; number++) await this.start(number)
    this.sayRoom()
  }

  // Workers

  private get limit(): number {
    return this.options.workers ?? mostWorkers()
  }
  /** Tell the Workers whether it makes sense to wait for another one. */
  private sayRoom(): void {
    const working = Array.from(this.remotes.values()).filter(
      ({ works, number }) => works && number !== LANES,
    ).length
    this.kernel.room = this.isFull ? 0 : Math.max(0, this.limit - working)
  }
  /** How many Workers for programs there are, or were a moment ago. */
  private get count(): number {
    return this.remotes.size + this.burying.size - (this.remotes.has(LANES) ? 1 : 0)
  }
  private async watchDisk(lockName: string): Promise<void> {
    await whenReleased(this.locks, lockName)
    if (!this.stopped) await this.undertaker.loseDisk(DISK_OWNER)
  }

  /** Resolves when the Worker takes programs, or was ended before. */
  async start(number: number): Promise<void> {
    if (this.remotes.has(number) || this.burying.has(number))
      throw new Error(`number ${number} is taken`)
    while (!(await this.tryStart(number)));
  }
  /** False when it has to be tried again, because this page had just lost its lock. */
  private async tryStart(number: number): Promise<boolean> {
    const { pageLock } = this
    const { changes } = pageLock
    const worker = new Worker(number === LANES ? "/lane-worker.js" : "/worker.js", {
      type: "module",
    })
    const birth = ++this.generation
    const lockName = `${pageLock.name}-${number}-${birth}`
    let settle = (_: boolean): void => {}
    let giveUp = (_: Error): void => {}
    const ready = new Promise<boolean>((resolve, reject) => {
      settle = resolve
      giveUp = reject
    })
    const remote: Remote = {
      worker,
      number,
      lockName,
      ready,
      settle,
      works: false,
      rest: NEVER_RESTED,
    }
    this.remotes.set(number, remote)
    worker.onerror = (event) => {
      const error = new Error(`Worker ${number}: ${event.message}`)
      // That changes nothing once it was ready.
      giveUp(error)
      if (this.remotes.get(number) === remote) this.fail(error, number)
    }
    worker.onmessage = ({ data }: MessageEvent<FromLaneWorker>) => {
      if ("ready" in data) settle(true)
      else if ("wanted" in data)
        this.runners!.start(data.wanted, data.init, (lost) => this.tellLost(remote, lost))
      else if ("spent" in data) this.runners!.end(data.spent)
      else if ("otherLocks" in data) settle(false)
      else if ("compiled" in data) this.share(data.compiled, number)
      else if ("asked" in data) this.pending.ask(data.asked)
      else if ("shared" in data) this.shareMemory(data.shared, number)
      else this.receive(data)
    }
    this.kernel.allow(number, birth)
    const setup = {
      memory: this.memory,
      at: this.at,
      image: this.image,
      number,
      lockName,
      birth,
      pageLock: pageLock.name,
      options: this.options.host ?? {},
      known: this.compiled,
      memories: this.memories,
      wait: this.wait,
      bell: this.bell,
    }
    if (number === LANES) this.runners!.begin(worker, setup)
    else this.send(remote, { setup })
    let isReady = false
    try {
      isReady = await ready
      if (isReady) {
        remote.works = this.remotes.get(number) === remote
        this.sayRoom()
        return true
      }
      await excuse(pageLock, changes)
      return this.remotes.get(number) !== remote
    } finally {
      if (!isReady) this.drop(remote)
    }
  }
  /** It runs nothing and never will. */
  private drop(remote: Remote): void {
    remote.worker.terminate()
    if (this.remotes.get(remote.number) === remote) this.remotes.delete(remote.number)
  }
  private send({ worker }: Remote, message: ToWorker): void {
    worker.postMessage(message)
  }
  private share(compiled: Compiled, from: number): void {
    const at = this.compiled.findIndex(({ id }) => id === compiled.id)
    // It comes again when it has forked, with what others need to go on with a child.
    if (at >= 0 && copiesOf(this.compiled[at]!) >= copiesOf(compiled)) return
    this.compiled.splice(at < 0 ? this.compiled.length : at, 1, compiled)
    for (const remote of this.remotes.values()) {
      if (remote.number === from) continue
      this.send(remote, { compiled })
      // An idle Worker whose programs park sleeps, and reads its messages when it is woken.
      if (this.wait === Wait.PARK || remote.number === LANES) this.kernel.wakeWorker(remote.number)
    }
  }
  /** The browser gives no Worker for a program behind a lane. */
  private tellLost({ worker, number }: Remote, lost: number): void {
    worker.postMessage({ lost } satisfies ToLaneWorker)
    this.kernel.wakeWorker(number)
  }
  private shareMemory(shared: KnownMemory, from: number): void {
    this.memories.push(shared)
    for (const remote of this.remotes.values()) {
      if (remote.number === from) continue
      this.send(remote, { shared })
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
    this.sayRoom()
    this.fail(new Error(`Worker ${number} was ended`), number)
    this.burying.add(number)
    remote.settle(true)
    // A Worker looks at this once it has its lock. So whoever finds the lock free from here on has the proof: the Worker
    // is gone, or it never began and won't.
    this.kernel.allow(number, NO_BIRTH)
    if (!mark) worker.terminate()
    const target = { worker, number, gone: whenReleased(this.locks, lockName) }
    const burial = await (mark ? this.undertaker.condemn(target) : this.undertaker.find(target))
    // Not when something failed: then nobody knows what the Worker still does, and its number stays out of use.
    this.burying.delete(number)
    this.startMissing()
    return burial
  }
  private freeNumber(): number {
    let number = 1
    while (this.remotes.has(number) || this.burying.has(number)) number++
    return number
  }
  /** Start Workers when processes wait for one, and end those that have had nothing to do for long. */
  private async watch(): Promise<void> {
    const { words } = this.kernel
    while (!this.stopped) {
      const now = Atomics.load(words, G.Demand)
      // Also when nobody has asked: there may have been no room when somebody did.
      this.startMissing()
      this.endResting()
      this.pending.look()
      this.lookAtLanes()
      await changeOrLook(words, G.Demand, now, LOOK_MS)
    }
  }
  /** One for each process in the queue, or a spare one. All start at the same time. */
  private startMissing(): void {
    if (this.isFull || this.stopped) return
    const free = this.limit - this.count
    const missing = Math.min(free, this.kernel.missingWorkers(this.starting))
    for (let i = 0; i < missing; i++) void this.startOne()
  }
  private async startOne(): Promise<void> {
    const number = this.freeNumber()
    const asked = performance.now()
    this.starting++
    try {
      await this.start(number)
      this.added.push(performance.now() - asked)
    } catch (error) {
      // The programs share the Workers that there are.
      this.isFull = true
      this.sayRoom()
      this.tellReload(error)
    } finally {
      this.starting--
    }
    // It was ended before it could take anything, so somebody still needs one.
    if (!this.remotes.has(number)) this.startMissing()
  }
  /** No program can be ended without the Worker that answers lanes. If it does not come back, its programs end with it, and a new one starts. */
  private lookAtLanes(): void {
    if (!this.remotes.get(LANES)?.works) return
    const now = performance.now()
    const pid = this.kernel.dyingIn(LANES)
    if (pid === NONE || pid !== this.dying.pid) this.dying = { pid, looks: 0, at: now }
    if (pid === NONE || now - this.dying.at < LOOK_MS) return
    this.dying = { pid, looks: this.dying.looks + 1, at: now }
    if (this.dying.looks >= DEAF_LOOKS) void this.replaceLanes()
  }
  private async replaceLanes(): Promise<void> {
    await this.kill(LANES)
    if (this.stopped) return
    await this.start(LANES).catch((error: unknown) => this.tellReload(error))
  }
  private tellReload(error: unknown): void {
    if (!(error instanceof NeedsReload)) throw error
    this.options.onNeedsReload?.(error)
  }
  private endResting(): void {
    if (this.wait === Wait.PARK) return
    const now = performance.now()
    let spare = this.kernel.spareWorkers
    for (const remote of this.remotes.values()) {
      if (
        remote.number === HOME ||
        remote.number === LANES ||
        !remote.works ||
        this.isAsked(remote.number)
      )
        continue
      const stamp = this.kernel.restingSince(remote.number)
      if (stamp !== remote.rest.stamp) remote.rest = { stamp, since: now }
      else if (
        stamp !== NONE &&
        now - remote.rest.since >= (this.options.restMs ?? REST_MS) &&
        spare-- > 0
      )
        void this.endIfResting(remote)
    }
  }
  /** The page waits for an answer from it. */
  private isAsked(number: number): boolean {
    return Array.from(this.waiting.values()).some((waiting) => waiting.number === number)
  }
  private async endIfResting(remote: Remote): Promise<void> {
    const { number, rest } = remote
    remote.rest = NEVER_RESTED
    const isThere = (): boolean => this.remotes.get(number) === remote
    const isRetired = await this.kernel.whenTaken(
      () => isThere() && this.kernel.retire(number, rest.stamp),
      LOOK_MS,
    )
    if (isRetired && isThere()) await this.kill(number)
  }

  // Calls to a Worker

  private receive({
    id,
    value,
    error,
    text,
  }: {
    id: number
    value?: unknown
    error?: string
    text?: string
  }): void {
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
  call<T>(
    op: string,
    args: readonly unknown[],
    onText?: (text: string) => void,
    number = HOME,
  ): Promise<T> {
    if (this.stopped) return Promise.reject(new Error(GIVEN_UP))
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
  /** How large each shared memory of programs is, in MiB. They never get smaller. */
  sharedMemories(): number[] {
    return this.memories.map(({ memory }) => {
      memory.grow(0)
      return memory.buffer.byteLength / 2 ** 20
    })
  }
  whereabouts(): string {
    const { w } = this.files
    const heads = ["LOCK", "DISK_WAKE", "DISK_IDLE", "SYNC_WANT", "SYNC_DONE", "COMMITS"] as const
    return this.kernel
      .describe()
      .concat(
        heads.map((name) => `${name} ${w[Head[name]]}`),
        this.runners?.describe() ?? [],
      )
      .join("\n")
  }
  /** It was given up without the lock, which nobody gives back any more. A disk Worker that somebody else brought may wait for it for good, so its owner has to end it. */
  isCutShort = false
  /**
   * Give everything up. No Worker that was told to stop can change anything, so nobody waits until the browser has ended them.
   * Only the volume has to be saved and closed, and that has a limit. Answers whether it was.
   */
  stop(): Promise<boolean> {
    return (this.stopping ??= this.giveUp())
  }
  private async giveUp(): Promise<boolean> {
    const { kernel, undertaker, remotes } = this
    this.stopped = undertaker.isOver = true
    this.pending.stop()
    this.ended.abort()
    // Whoever has the lock finishes its change first. If it never does, what is in memory is not fit to be saved.
    const isWhole =
      (await kernel.whenTaken(() => (kernel.dismissAll(), true), LAST_SAVE_MS)) ?? false
    // Without the lock nobody is marked. Whoever waits for it would take it from a marked Worker in the middle of its change.
    this.isCutShort = !isWhole
    for (const { worker, number } of remotes.values()) {
      worker.terminate()
      this.fail(new Error(GIVEN_UP), number)
    }
    this.runners?.stop()
    const isKept = isWhole && (await this.closeVolume())
    if (!this.options.startDisk) this.disk?.terminate()
    this.pageLock.release()
    return isKept
  }
  /** The disk Worker saves, closes the file and gives its lock back, or whoever owns it had it do so before. */
  private async closeVolume(): Promise<boolean> {
    const { w } = this.files
    if (!this.options.volume) return true
    let isGone = false
    void this.diskLost?.then(() => (isGone = true))
    const end = performance.now() + LAST_SAVE_MS
    if (!this.options.startDisk) letGo(w)
    while (
      !this.options.startDisk &&
      !isGone &&
      fileState(w) !== FileState.CLOSED &&
      performance.now() < end
    )
      await new Promise((resolve) => setTimeout(resolve, SAVE_LOOK_MS))
    return fileState(w) === FileState.CLOSED && isSaved(w)
  }
  diskNumbers(): Record<string, number> {
    const w = this.files.w
    return {
      commits: w[Head.COMMITS]!,
      logBytes: w[Head.LOG_BYTES]!,
      writeUs: w[Head.WRITE_US]!,
      flushUs: w[Head.FLUSH_US]!,
      pagesOut: w[Head.PAGES_OUT]!,
      pagesIn: w[Head.PAGES_IN]!,
      checkpoints: w[Head.CHECKPOINTS]!,
    }
  }
}

/** Mounts the volume, or makes an empty file system in memory. Before that nobody may use the store. */
async function openFiles(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  options: SystemOptions,
  pageLock: KeptLock,
  bell: BellOf | undefined,
): Promise<Worker | undefined> {
  const { volume, checkpointAt, memoryPlaces: places = MEMORY_PLACES } = options
  if (!volume) {
    SharedStore.format(memory, at, false)
    return undefined
  }
  const setup: DiskSetup = {
    memory,
    at,
    name: volume,
    life: pageLock.name,
    pageLock: pageLock.name,
    checkpointAt,
    places,
    bell,
  }
  if (options.startDisk) return options.startDisk(setup)
  let disk: Worker | undefined
  while (!disk) disk = await startDisk(setup, pageLock)
  return disk
}
/** Undefined when it has to be tried again, because this page had just lost its lock. */
async function startDisk(setup: DiskSetup, pageLock: KeptLock): Promise<Worker | undefined> {
  const { changes } = pageLock
  const worker = new Worker("/disk-worker.js", { type: "module" })
  const answer = await new Promise<FromDisk>((resolve, reject) => {
    worker.onmessage = ({ data }: MessageEvent<FromDisk>) => resolve(data)
    worker.onerror = (event) => reject(new Error(event.message))
    worker.postMessage(setup)
  })
  if ("ready" in answer) {
    // A desktop asks here what to do with the commits after that, and `forgetLoss` tells the disk Worker.
    const { lostSince } = answer
    if (lostSince !== undefined)
      console.error(
        lostSince === 0
          ? "the disk has lost everything that was saved"
          : `the disk has lost changes that were saved after ${new Date(lostSince).toISOString()}`,
      )
    // Its Web Lock is free only when it is gone, and that is what everybody is told by.
    worker.onmessage = ({ data }: MessageEvent<FromDisk>) => {
      if (!("error" in data)) return
      worker.terminate()
      console.error("disk Worker:", data.error)
    }
    return worker
  }
  worker.terminate()
  if ("error" in answer) throw new Error(answer.error)
  await excuse(pageLock, changes)
  return undefined
}

let system: System | undefined
let locks: SuspendableLocks | undefined
let printed = ""
/** The system that runs now. */
export const current = (): System => system!
export const ops: Record<string, (...args: never[]) => Promise<unknown>> = {
  async boot(options: SystemOptions = {}) {
    await system?.stop()
    system = undefined
    const started = performance.now()
    locks = new SuspendableLocks()
    system = await System.boot({
      guests: GUEST_NAMES,
      locks,
      onNeedsReload: ({ message }) => console.error(message),
      ...options,
    })
    return performance.now() - started
  },
  async disk() {
    return system!.diskNumbers()
  },
  async workers() {
    return system!.remotes.size
  },
  /** How long each Worker took that was started because one was missing. */
  async added() {
    return system!.added
  },
  async pageKey() {
    return pageKey(system!.kernel)
  },
  /** An operation of another Worker than the first. */
  async on(number: number, op: string, ...args: unknown[]) {
    return system!.call(op, args, undefined, number)
  },
  async kill(number: number, mark: boolean) {
    return system!.kill(number, mark)
  },
  async start(number: number) {
    return system!.start(number)
  },
  /** Whether the page would notice that this Worker lives: its lock must be refused to the page. */
  async seesAlive(number: number) {
    return navigator.locks.request(
      system!.remotes.get(number)!.lockName,
      { ifAvailable: true },
      (lock) => lock === null,
    )
  },
  /** End a Worker, and suspend the page while it waits for proof. */
  async killSuspended(number: number, mark: boolean) {
    const kill = system!.kill(number, mark)
    locks!.suspend()
    return kill
  },
  async suspend() {
    locks!.suspend()
  },
  /** What the Workers found in kept instances, with the option `checked`, and how many they kept. */
  async leftovers() {
    const all = await Promise.all(
      Array.from(system!.remotes.keys())
        .filter((number) => number !== LANES)
        .map((number) => system!.call<SlotCounts>("memories", [], undefined, number)),
    )
    const sum = (what: "made" | "reused" | "dropped" | "checked"): number =>
      all.reduce((total, counts) => total + counts[what], 0)
    return {
      made: sum("made"),
      reused: sum("reused"),
      dropped: sum("dropped"),
      checked: sum("checked"),
      wrong: all.flatMap(({ wrong }) => wrong),
    }
  },
  /** Where every Worker is, for one that does not answer. */
  async whereabouts() {
    return system!.whereabouts()
  },
  async sharedMemories() {
    return system!.sharedMemories()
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
    void system!
      .call<{ status: number; err: string }>(
        "stream",
        [["-c", script], "/work"],
        (text) => (printed += text),
      )
      .then(
        ({ status, err }) => (printed += `status ${status} ${err}`),
        (error: unknown) => (printed += String(error)),
      )
  },
  async printed() {
    return printed
  },
  /** One part of the contract test for the calls in `core/`. */
  async contract(part: string) {
    const worker = new Worker("/contract-worker.js", { type: "module" })
    const request: PartRequest = { part }
    const answer = await new Promise<PartAnswer>((resolve, reject) => {
      worker.onmessage = ({ data }: MessageEvent<PartAnswer>) => resolve(data)
      worker.onerror = (event) => reject(new Error(event.message))
      worker.postMessage(request)
    })
    worker.terminate()
    if ("error" in answer) throw new Error(answer.error)
    return answer
  },
  /** The Worker in which a process runs. */
  async workerOf(pid: number) {
    const { kernel } = system!
    return kernel.proc(kernel.find(pid), P.Worker)
  },
  /** Settled when a system with a process number 1 is over. */
  async over() {
    return whenOver(system!.kernel)
  },
  /** End the disk Worker in the middle of whatever it does. */
  async killDisk() {
    system!.disk!.terminate()
    await system!.diskLost
  },
}
Object.assign(globalThis, {
  lab: (op: string, ...args: unknown[]): Promise<unknown> =>
    ops[op] ? ops[op](...(args as never[])) : system!.call(op, args),
})
