/** The page: makes the shared memory, starts Workers when they are wanted, and ends them. */
import { WorkerEnded, type StreamFailure } from "../late/program-response.ts"
import type { Compiler } from "./api/catalog/stream.ts"
import { Head } from "../tables/store.ts"
import type { BellOf } from "../tables/process.ts"
import { wordsOf, unlessTold } from "../core.ts"
import { DISK_OWNER, G, HOME, LANES, NO_BIRTH, NONE } from "../tables/layout.ts"
import { type KernelLayout, kernelLayout, type Sizes } from "../tables/memory.ts"
import type { PageBuffers } from "../shared-memory/delivery/page.ts"
import { systemBuffers } from "../shared-memory/delivery/system.ts"
import type { ToPage } from "../shared-memory/delivery/mail.ts"
import { serveFiles } from "../shared-memory/files/page.ts"
import { publishFor } from "../shared-memory/files/publish.ts"
import { PageSweep } from "../shared-memory/sweep/page.ts"
import { PAGE_BYTES } from "../../memory/wasm-pages.ts"
import { lifeLock, watchSite } from "../../store/disk/disk-watch.ts"
import type { CoreModules } from "../core/core.ts"
import { RuntimeFileError } from "../../core/control/runtime-file-error.ts"
import {
  CORE_FILE,
  type CoreSource,
  type GetModule,
  LANES_FILE,
  type ModuleOf,
} from "../core/source.ts"
import type { Areas } from "../core/tables.ts"
import { compileForLanes, type Gates, loadModules } from "../core/load.ts"
import { fetchModule, unusable } from "./first-core.ts"
import { PageInRust, PageOwner } from "../core/page-in-rust.ts"
import type { Handing } from "../lane/handing.ts"
import { makeBell } from "../lane/layout.ts"
import {
  type FromLaneWorker,
  isRunnerNews,
  type RunnerNews,
  type ToLaneWorker,
} from "../lane/messages.ts"
import { reservedFor } from "../worker/settled.ts"
import type { KnownMemory } from "../worker/shared-images.ts"
import { KeptLock, type Locks } from "../../store/disk/web-locks.ts"
import { brokenTable } from "./own/broken-table.ts"
import { type Burial, Undertaker } from "./burial.ts"
import { EBADF, ENODEV } from "../abi/wire.ts"
import { Ask, type Desk, type Gone, type GraphicsRequest } from "../graphics/messages.ts"
import { ForkFiles } from "./fork/files.ts"
import { ProgramBytes } from "./fork/program-bytes.ts"
import type { MakeWorker } from "./first-workers.ts"
import { Remembered, siteBook } from "./own/remembered.ts"
import { type Sources, sourcesOf } from "./sources.ts"
import { CompiledFiles } from "./compiled-files.ts"
import type { CountedMemory } from "./memory/counted-memory.ts"
import { PageAllowance } from "./memory/page-allowance.ts"
import { TableHolders } from "./memory/table-holders.ts"
import type { Lanes } from "./lanes.ts"
import {
  Busy,
  type DiskSetup,
  type DiskTrouble,
  type FoundVolume,
  type MemorySetup,
  type Patience,
  type TellStage,
} from "./disk-messages.ts"
import { errorOf } from "./disk-errors.ts"
import { hasLostVolume, lossOf } from "./loss.ts"
import { formatInMemory, memoryLimit, startWhenNeeded } from "./memory-files.ts"
import { diskEnded, isAllSaved, type OwnDisk } from "./own-disk.ts"
import { unlessAborted } from "../late/aborts.ts"
import { LastCalls } from "./own/last-calls.ts"
import { dismissAll, dismissLate, LAST_LOCK_MS } from "./own/last-lock.ts"
import { PageFiles } from "./page-files.ts"
import { besides, programRows } from "./program-rows.ts"
import {
  fetchBytes,
  type fetchJson,
  type HowToLoad,
  type Load,
  loading,
  loadScript,
} from "./runtime-files.ts"
import { startOwnDisk } from "./start-own.ts"
import { NeedsReload, OtherBuild, OtherLocks } from "./needs-reload.ts"
import { type StartLimit, TookTooLong, within, withSecond } from "./start-limit.ts"
import { TABLES_VERSION } from "../tables-version.ts"
import { WorkerStarts } from "../worker-starts.ts"
import type { HostOptions, SentOptions } from "../worker/options.ts"
import { tellClock } from "../worker/page-clock.ts"
import { answerWorker } from "../worker/start/seen.ts"
import { Pending, type Supplier } from "../late/pending.ts"
import { oneInEach, type ProgramRow } from "../late/start-names.ts"
import type { Compiled, CompiledFile } from "../worker/program.ts"
import type { ForkFileRequest } from "../worker/fork-files.ts"
import { unloadedError } from "../shared-memory/exchange/unloaded.ts"
import { reasonOf } from "../worker/script/error.ts"
import {
  type ImageData,
  imageBytes,
  installImage,
  loadImage,
  SystemImage,
} from "../late/system-image.ts"
import type { ToWorker } from "../worker/messages.ts"
import { changeOrLook } from "../events/page-waits.ts"
import { createModuleWorker } from "../../browser/worker/source.ts"
import { Errno } from "../../vfs/errno.ts"
import type { OwnerLoss } from "../../vfs/runtime-error.ts"
import { RuntimeStartupStage as Stage } from "../../vfs/shared/startup-stage.ts"

/** Without a word about it, a start waits for as long as somebody else has the volume. */
const PATIENT: Patience = { onBusy: Busy.Wait, reloadGraceMs: 0, handoffTimeoutMs: 20_000 }

export interface SystemOptions extends Sizes {
  /** Where the kernel's core comes from. */
  readonly core: CoreSource
  /** Names the Web Locks that say whether its page and its Workers live. No other system may have it. */
  readonly name?: string
  /** The name of an OPFS volume. Without one, files are only in memory. */
  readonly volume?: string
  readonly checkpointAt?: number
  /**
   * Gives a disk Worker that has mounted the volume, and that touched the tables only once it was sure to have the page's Web Locks.
   * Whoever gives it watches the site too, and ends the Worker.
   * Without it, one is started that waits for the volume by itself.
   */
  readonly startDisk?: (setup: DiskSetup) => Promise<Worker>
  /** How long to wait for the volume, and who hears how far that is. */
  readonly patience?: Patience
  readonly tellStage?: TellStage
  /** For what the start waits for from the server, from the disk and from its Workers, each by itself. */
  readonly startLimit?: StartLimit
  /** How long the disk may take nothing at the end, before what isn't saved is given up. */
  readonly saveLimitMs?: number
  /** How long calls about files may still wait at the end. Without it, for `saveLimitMs` after `stop()`. */
  readonly lastCalls?: LastCalls
  /** Ends the start, with all that it has begun. After that, it says that no Worker is to be started any more. */
  readonly signal?: AbortSignal
  /** Where the runtime's files are. Those that it doesn't name lie at the root of the page's site. */
  readonly sources?: Partial<Sources> | undefined
  /** Makes the disk Worker and those for programs. Some may have begun before the start. */
  readonly makeWorker?: MakeWorker | undefined
  /** Gets the files of `core`. Some may have begun to come before the start. */
  readonly getModule?: GetModule | undefined
  /** The program list may have begun to come with the core. */
  readonly getManifest?: typeof fetchJson | undefined
  /** Gives the programs that are there from the start. Without it they come from the page's server. */
  readonly firstPrograms?: (() => Promise<Programs>) | undefined
  /** Where its shared memory is counted. */
  readonly counted?: CountedMemory
  /** The volume is not this system's any more. Nothing is saved from then on. */
  readonly onLost?: (loss: OwnerLoss) => void
  /**
   * How many Workers may run programs, and how many start at once. Without the first it is `mostWorkers`. One is enough
   * to begin with: another is added when programs compute side by side, and ends when it has rested for `restMs`.
   */
  readonly workers?: number
  readonly warm?: number
  readonly restMs?: number
  /**
   * So many pages all files in memory may have together, as those in `/run`. Without a volume that is all files there are, and no
   * disk Worker before one is needed.
   */
  readonly memoryPages?: number
  readonly host?: Partial<HostOptions>
  /** Workers for programs with an adapter that are started before one is wanted. */
  readonly runners?: number
  /** Tries before an end of a lane goes to sleep. */
  readonly laneSpins?: number
  /** How programs with an adapter get to their Workers. Otherwise what is safe in this browser. */
  readonly laneHanding?: Handing
  /** Test programs to add to the released ones. */
  readonly guests?: readonly string[]
  /** Brings files and names that programs want and that are not there yet. */
  readonly supplier?: Supplier
  /** The page's Web Locks. A test takes them away as a browser may. */
  readonly locks?: Locks
  /** How long a `fork` waits for a file at the most, for tests. */
  readonly forkFileMs?: number
  /** Hears of what no call can answer with. `console.error` when nobody listens. */
  readonly onError?: (error: unknown) => void
  /** The tables are broken, and this system has ended itself. `onError` hears of it too. */
  readonly onBroken?: ((error: Error) => void) | undefined
  /** No Worker can be started any more, see `NeedsReload`. Programs go on in those that there are. */
  readonly onNeedsReload?: (error: NeedsReload) => void
}
/** With an address or a function for each file. */
interface FullOptions extends SystemOptions {
  readonly sources: Sources
}
/** Once the core has come. All Workers make theirs of the same modules, also the one for the disk. */
interface LoadedOptions extends FullOptions {
  readonly host: SentOptions
}
interface Remote {
  readonly worker: Worker
  /** Its number in the kernel. */
  readonly number: number
  readonly lockName: string
  /** Settled after welcome, or when this start ends without it. False when the Worker could not be started. */
  readonly ready: Promise<boolean>
  settle(hasStarted: boolean): void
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
const COMPILER_LOOKS = 48
/** The Worker that answers lanes ends what was killed at once. When it has not after so many looks, it never will. */
const DEAF_LOOKS = 20
const SAVE_LIMIT_MS = 10_000
/** A command that follows soon still finds the Workers that the last one needed. */
const REST_MS = 10_000
/** More have not made anything faster: programs then share the caches and the memory of the computer. */
const MOST_WORKERS = 8
export const mostWorkers = (): number => Math.min(MOST_WORKERS, navigator.hardwareConcurrency || 1)
const limitOf = ({ workers = mostWorkers() }: SystemOptions): number => workers
/** The first Worker. */
const FEWEST = 1
const GIVEN_UP = "this system was given up"
const STUCK_AT_END =
  "A Worker stopped in the middle of a change and did not end in time. Changes since the last completed save are lost. " +
  "Reload the page before you open the workspace again."
const startFailed = (number: number): Error => new Error(`Worker ${number} could not be started`)
const workerEnded = (number: number): Error => new WorkerEnded(`Worker ${number} was ended`)
/** For a page without storage, whose files were with the Worker. */
const FILES_LOST: DiskTrouble = {
  errno: Errno.EIO,
  message: "The files in memory are lost: the Worker that keeps them has ended",
}

/** The system's programs with their bytes, in the order of their rows. */
export interface Programs {
  readonly rows: readonly ProgramRow[]
  readonly image: ImageData
}
async function loadPrograms(
  load: Load,
  { sources: { manifest }, getManifest, guests = [] }: FullOptions,
  haveAsked: () => void,
): Promise<Programs> {
  const added = guests.map((id): ProgramRow => ({ id, path: `/usr/bin/${id}`, aliases: [] }))
  const rows = (await programRows(load, manifest, getManifest)).concat(added)
  const addressOf = (id: string): string =>
    manifest === undefined || guests.includes(id) ? `/${id}.wasm` : besides(manifest, `${id}.wasm`)
  const image = loadImage(rows, (id) => load(fetchBytes, addressOf(id)))
  haveAsked()
  return { rows, image: await image }
}
/** Each host supplies its file addresses. Only a program with an adapter asks for the lane module. */
export function coreIn(
  { core, laneCore }: Pick<Sources, "core" | "laneCore">,
  getModule = fetchModule,
): CoreSource {
  return {
    addressOf: (file) => (file === CORE_FILE ? core() : laneCore()),
    getModule,
    loadModules,
    PageInRust,
  }
}
function loadFailure(source: CoreSource, cause: unknown, file = CORE_FILE): unknown {
  if (!(cause instanceof WebAssembly.LinkError || cause instanceof WebAssembly.CompileError))
    return cause
  return unusable(source.addressOf(file), cause)
}
function linkPage(core: PageInRust, source: CoreSource): void {
  try {
    core.makeReady()
  } catch (cause) {
    throw loadFailure(source, cause)
  }
}

const modulesOf =
  (core: CoreSource, load: Load, getModule = core.getModule): ModuleOf =>
  async (file) =>
    (await load(getModule, core.addressOf(file))).module
/**
 * The script and the module for programs behind lanes, side by side. The first failure of the two is the answer. A module of no use may
 * come after that, and its own promise still says so, or the next try would get it from the browser's cache.
 */
export function loadForLanes<T>(
  core: CoreSource,
  getScript: () => Promise<T>,
  how: HowToLoad,
): Promise<[script: T, module: WebAssembly.Module]> {
  const module = loading((load) => compileForLanes(modulesOf(core, load)), how).catch(
    (cause: unknown) => {
      // Outside a page the file was there, and only its compile failed.
      throw loadFailure(core, cause, LANES_FILE)
    },
  )
  return Promise.all([loadScript(getScript, import.meta.url, how), module])
}
/** What the page works on the tables with. */
interface PageSide {
  readonly kernel: PageOwner
  readonly core: PageInRust
  readonly modules: CoreModules
}
/** What a start knows before it has loaded anything. */
interface Ground {
  readonly options: FullOptions
  readonly at: KernelLayout
  readonly areas: Areas
  readonly bell: BellOf
}
/**
 * All that a start can do while its programs come. It works on tables that nobody else has yet, and asks for no lock and no volume.
 */
async function whileProgramsCome(
  source: CoreSource,
  moduleOf: ModuleOf,
  { at, areas, bell, options }: Ground,
  gates: Gates,
): Promise<PageSide> {
  const { volume, onError = console.error, makeWorker, sources, startDisk } = options
  const modules = await source.loadModules(moduleOf, at, areas, gates)
  const kernel = new PageOwner(
    wordsOf(modules),
    at,
    bell,
    (owner) => new source.PageInRust(owner, modules, onError),
  )
  kernel.broken.errorOf = brokenTable
  const { page: core } = kernel
  if (!volume) core.makeReady()
  else if (!startDisk)
    makeWorker?.prepareDisk?.(
      sources.disk,
      { version: TABLES_VERSION, prepare: modules, at, bell },
      options.counted,
    )
  return { kernel, core, modules }
}
/** Downloads and memory admission happen before the page takes a lock or starts a disk. */
function loadPage(ground: Ground): Promise<[Programs, PageSide]> {
  const { options, bell } = ground
  const { counted, core: source, firstPrograms } = options
  const asked = Promise.withResolvers<void>()
  if (firstPrograms) asked.resolve()
  const admit = (bytes: number, over: AbortSignal): void => {
    over.throwIfAborted()
    counted?.addWasm(bytes / PAGE_BYTES)
    counted?.add(bell.words.byteLength)
  }
  // Side by side: after the programs, the page would wait for the core for as long as it takes to fetch and compile it.
  return loading(
    (load, over) =>
      Promise.all([
        firstPrograms?.() ?? loadPrograms(load, options, asked.resolve),
        whileProgramsCome(source, modulesOf(source, load, options.getModule), ground, {
          asked: asked.promise,
          admit: (bytes) => admit(bytes, over),
        }).catch((cause: unknown) => {
          throw loadFailure(source, cause)
        }),
      ]),
    options,
  ).catch((error: unknown) => {
    // The first disk may still hold the tables. Its release is independent of this failure.
    counted?.end()
    throw error
  })
}
/** One that a Worker has made itself has all copies, so it is worth more than a file of the build. */
const copiesOf = (compiled: Compiled): number =>
  isWhole(compiled) ? Infinity : (compiled.companions?.length ?? 0)
const isWhole = ({ companions = [], fork }: Compiled): boolean => companions.length === fork?.files

/** For a page that has opened no display, so that no program can have a graphics card. */
const NO_DESK: Desk = {
  answer: ({ kind }) => (kind === Ask.Open ? -ENODEV : -EBADF),
  hear() {},
}

export class System {
  readonly memory: SharedArrayBuffer
  readonly kernel: PageOwner
  /** The page's calls to the core, for all its parts. */
  readonly core: PageInRust
  readonly files: PageFiles
  readonly buffers: PageBuffers | undefined
  /** Lets go what no program has mapped any more. */
  private readonly mapped: PageSweep | undefined
  readonly remotes = new Map<number, Remote>()
  /** Settled when the disk Worker is gone, however it ended, or when the system is over. */
  private diskGone: Promise<void> | undefined
  /** Settled when everybody has been told of that, or when nobody will be. */
  diskLost: Promise<void> | undefined
  /** Why the volume was lost, if it was. */
  loss: OwnerLoss | undefined
  readonly undertaker: Undertaker
  readonly pending: Pending
  readonly locks: Locks
  /** How long each Worker took to start that the queue asked for. */
  readonly added: number[] = []
  /** Workers that the queue asked for and that are starting. */
  private starting = 0
  private readonly starts = new WorkerStarts()
  /** Why no Worker can be started any more. */
  private needsReload: NeedsReload | undefined
  /** Of the Worker that keeps files in memory. */
  private readonly keeperStarts = new WorkerStarts()
  /** Those that somebody has to start again, because no other one can stand in for them: the first Worker, and that for lanes. */
  private readonly lost = new Set<number>()
  /** Numbers of ended Workers that cannot be used again yet. */
  private readonly burying = new Set<number>()
  private readonly compiled: Compiled[] = []
  private readonly compiledFiles = new CompiledFiles()
  private readonly memories: KnownMemory[] = []
  /** The Web Locks of all Workers with the tables that may still be there. */
  private readonly holders: TableHolders
  /** Who answers for the graphics card, once the page has a display. */
  desk: Desk = NO_DESK
  /** Only once a program with an adapter was loaded. */
  lanes: Lanes | undefined
  private opening: Promise<Lanes> | undefined
  readonly forkFiles: ForkFiles
  readonly programBytes = new ProgramBytes()
  /** Only a page with a volume has them, because only a volume has copies from earlier pages. */
  remembered: Remembered | undefined
  /** What Workers have said that only the page's owner can put right. Each says it by itself. */
  private readonly problems = new Set<string>()
  private readonly waiting = new Map<number, Waiting>()
  private nextId = 0
  private generation = 0
  private stopped = false
  private stopping: Promise<boolean> | undefined
  /** A program behind a lane that was killed, how often the page has seen it since, and when last. */
  private dying = { pid: NONE, looks: 0, at: 0 }
  private readonly ended = new AbortController()
  /**
   * Ends a Worker for files in memory that is still starting. Later than `ended`: it may have the kernel's lock, and the end of this
   * system waits for that.
   */
  private readonly keeperEnd = new AbortController()
  /**
   * Ends the watch over the site's data. Later than `ended`: the last save can go on for a while, and the disk Worker has to close its
   * file as soon as the site is cleared. Chromium before 161 deletes what other pages have saved since when it closes only later.
   * It also ends what the system itself still waits for from the browser about its Workers. The proof is then only for `endMemory`.
   */
  private readonly watchEnd = new AbortController()

  private constructor(
    { kernel, core }: PageSide,
    readonly at: KernelLayout,
    readonly image: ImageData,
    readonly options: LoadedOptions,
    private readonly pageLock: KeptLock,
    /** Without a volume there is none until the shared pages run low. */
    private own: OwnDisk | undefined,
    /** One that somebody else has started, and ends. */
    private readonly brought: Worker | undefined,
    readonly bell: BellOf,
    private readonly allowance: PageAllowance,
  ) {
    const { onError = console.error } = options
    const { memory } = kernel
    this.memory = memory
    this.kernel = kernel
    this.core = core
    this.buffers = systemBuffers(this, core, this.watchEnd.signal)
    this.mapped =
      this.buffers && new PageSweep({ kernel, page: core, homes: this.buffers, failed: onError })
    const { forkTool } = options.sources
    this.forkFiles = new ForkFiles({
      tool: forkTool,
      programBytes: (program, signal) => this.programBytes.bytesOf(program, signal),
      onError,
      limitMs: options.forkFileMs,
    })
    const { saveLimitMs = SAVE_LIMIT_MS } = options
    const { lastCalls = new LastCalls(saveLimitMs, this.ended.signal) } = options
    kernel.broken.onFound = (error) => this.endBroken(error)
    this.files = new PageFiles(core.files, lastCalls)
    if (this.buffers) serveFiles(core, this.buffers, publishFor)
    this.undertaker = new Undertaker(this.kernel)
    this.pending = new Pending(
      this.kernel,
      this.files,
      options.supplier ?? {},
      (ino, source, bytes, signal) =>
        this.call("fillPending", [ino, source, bytes], undefined, this.anyNumber, signal),
    )
    this.locks = options.locks ?? navigator.locks
    this.holders = new TableHolders(this.locks)
    if (this.disk) this.diskJoined()
  }

  get disk(): Worker | undefined {
    return this.own?.worker ?? this.brought
  }
  /** The volume as it was before this page has changed anything. Undefined for files in memory. */
  get found(): FoundVolume | undefined {
    return this.own?.found
  }

  static async boot(options: SystemOptions): Promise<System> {
    try {
      return await System.begin({ ...options, sources: { ...sourcesOf("/"), ...options.sources } })
    } catch (error) {
      options.counted?.endUnused()
      throw error
    }
  }
  private static async begin(options: FullOptions): Promise<System> {
    const { signal, counted, core: source, volume } = options
    signal?.throwIfAborted()
    const at = kernelLayout(options)
    // Asked once, because developer tools can change what the browser says. A Worker above that number would have no area.
    const workers = limitOf(options)
    // Also a page without a volume starts the disk Worker once its cache is short of room.
    const areas = { workers: Math.max(workers, options.warm ?? FEWEST), hasDisk: true }
    // The Workers get the bell before there is a program with an adapter: a later message could miss one that computes or sleeps.
    const bell = { worker: LANES, words: new Int32Array(makeBell()) }
    const [{ rows, image }, page] = await loadPage({ at, areas, bell, options })
    const { memory, broken: tables } = page.kernel
    // The disk Worker can find something wrong while it opens the volume. From its beginning on, the system does more than this.
    tables.onFound = (error) => tellBroken(options, error)
    const { name = `page-${Math.random()}` } = options
    const pageLock = new KeptLock(options.locks ?? navigator.locks, name)
    let system: System | undefined
    let opening: Promise<OpenFiles> | undefined
    const cancel = volume && !options.startDisk ? new AbortController() : undefined
    try {
      counted?.add(imageBytes(image))
      await unlessAborted(pageLock.held, signal)
      const withCore = { ...options, host: { ...options.host, core: page.modules } }
      const disk = cancel ? { ...withCore, signal: duringOpen(cancel, signal) } : withCore
      opening = openFiles(memory, at, image, disk, pageLock, bell)
      // While the disk Worker opens the volume, the page thread is free of program downloads.
      if (volume) linkPage(page.core, source)
      // A bounded ledger calls back immediately. Link first so that a wrong build keeps its cause.
      const allowance = new PageAllowance(counted, page.core)
      const { own, brought } = await opening
      const chosen = { ...withCore, workers }
      system = new System(page, at, image, chosen, pageLock, own, brought, bell, allowance)
      for (const [program, { copies }] of rows.entries())
        if (copies) system.forkFiles.place(program, copies)
      await system.openWithDisk()
      tables.mustBeWhole()
    } catch (error) {
      const broken = tables.found()
      if (system) await system.stopFailedStart()
      else discardOpening(options, pageLock, opening, cancel)
      pageLock.release()
      throw broken ?? error
    }
    system.watch().catch(unlessTold)
    return system
  }
  /**
   * Open, but not without the disk Worker. Whoever gives this start up ends that one, and can do no more. Any other Worker may have
   * ended in silence, and then what this waits for never comes.
   */
  private async openWithDisk(): Promise<void> {
    const opening = this.open()
    const lost = this.diskGone?.then(() => {
      throw this.own?.trouble ? errorOf(this.own.trouble) : diskEnded()
    })
    try {
      await unlessAborted(lost ? Promise.race([opening, lost]) : opening, this.options.signal)
    } catch (error) {
      // The disk Worker marks its end before this page hears of it, and the stop that follows would keep it from being told. That
      // stop also ends the wait for the lock, which somebody may keep for good.
      if (hasLostVolume(this.files)) this.tellDiskLost().catch(unlessTold)
      throw error
    }
  }
  private async open(): Promise<void> {
    const { volume, warm = FEWEST, tellStage, startLimit } = this.options
    if (volume) {
      this.diskGone = this.whenGone(this.own)
      this.diskLost = this.diskGone.then(() => this.tellDiskLost()).catch(unlessTold)
      if (!this.options.startDisk) this.openSite()
      tellStage?.(Stage.StorageReady)
    } else {
      this.diskLost = this.keepInMemory().catch(unlessTold)
    }
    const installing = installImage(this.files, new SystemImage(this.image), this.ended.signal)
    await within(installing, "the disk", startLimit)
    await this.startNeeded(HOME)
    for (let number = 1; number < warm; number++) await this.startNeeded(number)
    this.sayRoom()
  }

  /** The page goes on without the site's databases, whatever is wrong with them. */
  private openSite(): void {
    const { onError = console.error } = this.options
    void this.watchSite().catch((error: unknown) =>
      console.error("no sign when the site is cleared:", error),
    )
    const image = new SystemImage(this.image)
    this.remembered = new Remembered(siteBook, image, onError, this.ended.signal)
    this.remembered.note(image.entries)
  }

  // Workers

  private get limit(): number {
    return limitOf(this.options)
  }
  /** Tell the Workers whether it makes sense to wait for another one. */
  private sayRoom(): void {
    const working = Array.from(this.remotes.values()).filter(
      ({ works, number }) => works && number !== LANES,
    ).length
    this.kernel.room = this.starts.isPossible ? Math.max(0, this.limit - working) : 0
  }
  /** The first Worker, or another one for programs while that one is away. */
  private get anyNumber(): number {
    if (this.remotes.get(HOME)?.works) return HOME
    const others = Array.from(this.remotes.values())
    return others.find(({ works, number }) => works && number !== LANES)?.number ?? HOME
  }
  /** How many Workers for programs there are, or were a moment ago. */
  private get count(): number {
    return this.remotes.size + this.burying.size - (this.remotes.has(LANES) ? 1 : 0)
  }
  private watchSite(): Promise<void> {
    const { own } = this
    const { w } = this.files
    return watchSite(w, this.watchEnd.signal, undefined, () => own?.endCleared(w), own?.sign)
  }
  /** Resolves when the disk Worker has ended, or has said that it does nothing any more. Also when this system is over. */
  private whenGone(own: OwnDisk | undefined): Promise<void> {
    const over = this.watchEnd.signal
    const wait = this.holders.whenGone(lifeLock(this.pageLock.name), over)
    const isReleased = whileNeeded(wait, this.ended.signal, over)
    return own ? Promise.race([isReleased, own.whenLost]) : isReleased
  }
  /** Starts the disk Worker of a page without a volume, once one is needed. Settled when that one has ended. */
  private async keepInMemory(): Promise<void> {
    const { undertaker, keeperStarts } = this
    const { signal } = this.keeperEnd
    let failure: unknown
    try {
      const own = await startWhenNeeded(this.files.w, this.at, this.ended.signal, {
        start: () => this.startKeeper(signal),
        isPossible: () => keeperStarts.isPossible,
        wake: () => undertaker.wakeDiskWaiters(),
      })
      this.own = own
      // The end is over, and found none to end.
      if (signal.aborted) return await own.end()
      await this.whenGone(own)
      failure = errorOf(own.trouble ?? FILES_LOST)
    } catch (error) {
      failure = error
    }
    // It may have gone with the lock, and the end of this system waits for that.
    if (this.kernel.broken.found() || signal.aborted) return
    if (this.stopped && !undertaker.hasLock(DISK_OWNER)) return
    await undertaker.loseDisk(DISK_OWNER)
    this.mapped?.wake()
    if (!this.stopped) this.tellFailure(failure)
  }
  /** `undefined` when it could not even begin. */
  private async startKeeper(signal: AbortSignal): Promise<OwnDisk | undefined> {
    const { memory, at, options, pageLock, bell } = this
    const { name: life } = pageLock
    const memoryPages = memoryLimit(options)
    const setup: MemorySetup = {
      version: TABLES_VERSION,
      memory,
      at,
      life,
      memoryPages,
      bell,
      core: options.host.core,
    }
    let hasBegun = false
    const onGoAhead = (): void => {
      hasBegun = true
      this.holders.joined(lifeLock(life))
    }
    const onSent = (): void => this.holdsTables(lifeLock(life))
    const whenGone = (over: AbortSignal): Promise<void> =>
      this.holders.whenGone(lifeLock(life), over)
    try {
      const source = options.sources.disk
      const hooks = { source, tellStage: undefined, signal, onSent, onGoAhead, whenGone }
      const quiet = { ...options, ...hooks }
      return await startOwnDisk(setup, quiet)
    } catch (error) {
      this.holders.ended(lifeLock(life))
      if (hasBegun || this.stopped) throw error
      const news = error instanceof NeedsReload ? error : this.keeperStarts.failed(error)
      if (news !== undefined) this.tellFailure(news)
      return undefined
    }
  }
  private async tellDiskLost(): Promise<void> {
    if (this.kernel.broken.found() || this.stopped) return
    this.loss = lossOf(this.files.w, this.own?.trouble)
    // Marked first. So whoever hears of it finds no file any more, also in the same moment.
    const marking = this.undertaker.loseDisk(DISK_OWNER)
    this.options.onLost?.(this.loss)
    await marking
    this.mapped?.wake()
  }

  /** Resolves when the Worker takes programs, or was ended before. A system that was given up starts none. */
  async start(number: number, limit = this.startLimit): Promise<void> {
    if (this.remotes.has(number) || this.burying.has(number))
      throw new Error(`number ${number} is taken`)
    if (!this.stopped) await this.startWorker(number, limit)
  }
  /** The same for one that this system can't do without. */
  private startNeeded(number: number): Promise<void> {
    return withSecond((limit) => this.start(number, limit), this.startLimit)
  }
  private get startLimit(): StartLimit {
    const { failures = 0, limitMs } = this.options.startLimit ?? {}
    return { failures: failures + this.starts.failures, limitMs }
  }
  private async startWorker(number: number, limit: StartLimit): Promise<void> {
    const { lanes, program, admission, folder } = this.options.sources
    const source = number === LANES ? lanes : program
    const { makeWorker = createModuleWorker } = this.options
    const worker = makeWorker(source)
    tellClock(worker)
    const birth = ++this.generation
    const lockName = `${this.pageLock.name}-${number}-${birth}`
    const { promise, resolve: settle, reject: giveUp } = Promise.withResolvers<boolean>()
    const remote: Remote = {
      worker,
      number,
      lockName,
      ready: promise.then((hasStarted) => {
        if (hasStarted && !this.isGivenUp(remote)) this.welcome(remote)
        return hasStarted
      }),
      settle,
      works: false,
      rest: NEVER_RESTED,
    }
    this.remotes.set(number, remote)
    worker.onerror = (event) => {
      if (this.kernel.broken.found()) return
      const error = new Error(`Worker ${number}: ${reasonOf(source, event)}`)
      // That changes nothing once it was ready.
      giveUp(error)
      if (this.remotes.get(number) !== remote) return
      this.fail(error, number)
      // It goes on. What the start can't answer with, nobody else would hear.
      if (remote.works) this.tellFailure(error)
    }
    worker.onmessage = ({ data }: MessageEvent<FromLaneWorker>) => {
      // Whatever a Worker still says comes too late then.
      if (this.kernel.broken.found()) return
      if ("here" in data) this.answer(remote).catch(giveUp)
      else if ("ready" in data) settle(true)
      else if (isRunnerNews(data)) this.hearAboutRunner(remote, data)
      else if ("otherLocks" in data) giveUp(new OtherLocks())
      else if ("otherBuild" in data) giveUp(new OtherBuild(`Worker ${number}`))
      else if ("notLinked" in data) giveUp(new WebAssembly.LinkError(data.notLinked))
      else if ("compiled" in data) this.share(data.compiled, number, data.bytes)
      else if ("compiledFile" in data) this.shareFile(data.compiledFile, number)
      else if ("wantPart" in data || "leavingPart" in data) this.hearAboutPart(remote, data)
      else if ("asked" in data) this.pending.ask(data.asked)
      else if ("shared" in data) this.shareMemory(data.shared, number)
      else if ("graphics" in data) this.hearAboutGraphics(remote, data)
      else if ("forkFile" in data) this.hearAboutFile(remote, data)
      else if ("problem" in data) this.hearOfProblem(new Error(data.problem))
      else if ("unloaded" in data) this.hearOfProblem(unloadedError(data.unloaded))
      else this.receive(data)
    }
    this.kernel.allow(number, birth)
    const setup = {
      version: TABLES_VERSION,
      memory: this.memory,
      at: this.at,
      image: this.image,
      number,
      lockName,
      birth,
      admission,
      folder,
      options: this.options.host,
      known: this.compiled,
      knownFiles: this.compiledFiles.all(),
      memories: this.memories,
      bell: this.bell,
    }
    let isReady = false
    try {
      // Without memory for the message this throws.
      if (number === LANES) this.lanes!.begin(worker, setup)
      else this.send(remote, { setup })
      // Only a Worker that received setup can have the tables or ask for this lock.
      this.holdsTables(lockName)
      await this.whenReady(remote, limit)
      isReady = true
    } finally {
      if (!isReady) this.drop(remote)
    }
  }
  /** From now on they count until this lock is free. */
  private holdsTables(lockName: string): void {
    const { counted } = this.options
    if (!counted) return
    counted.sentToWorker()
    this.holders.add(lockName)
  }
  /** It has opened the volume with its lock. */
  private diskJoined(): void {
    const life = lifeLock(this.pageLock.name)
    this.holdsTables(life)
    this.holders.joined(life)
  }
  private endWorker({ worker, lockName }: Remote): void {
    worker.terminate()
    this.holders.ended(lockName)
  }
  private hearAboutPart(remote: Remote, message: ToPage): void {
    this.buffers?.receive(remote, message)
    this.mapped?.wake()
  }
  private isGivenUp(remote: Remote): boolean {
    return this.stopped || this.remotes.get(remote.number) !== remote
  }
  /** Before that it touches nothing that others use, see `worker/start/seen.ts`. */
  private answer(remote: Remote): Promise<void> {
    const { worker, lockName } = remote
    return answerWorker(worker, lockName, this.locks, () => this.isGivenUp(remote))
  }
  private welcome(remote: Remote): void {
    remote.works = true
    this.buffers?.welcome(remote)
    this.holders.joined(remote.lockName)
    this.starts.succeeded()
    this.sayRoom()
    void this.watchOver(remote)
  }
  /**
   * As `Remote.ready`. The browser may end a Worker without a word before the page watches its lock. One that is only slow must not
   * begin later, so it is ended like any other.
   */
  private async whenReady({ ready, number }: Remote, limit: StartLimit): Promise<void> {
    try {
      await within(ready, `Worker ${number}`, limit)
    } catch (error) {
      if (error instanceof TookTooLong) await this.endSilent(number, limit)
      throw error
    }
  }
  /**
   * That needs the browser's proof that it is gone, and then the store's lock. When one of them doesn't come, its number stays out of
   * use, and a second Worker can't help.
   */
  private async endSilent(number: number, limit: StartLimit): Promise<void> {
    try {
      await within(this.kill(number), `the end of Worker ${number}`, limit)
    } catch (cause) {
      throw new Error(`Worker ${number} stayed silent, and its end could not be waited for`, {
        cause,
      })
    }
  }
  /** A Worker that is being ended may still ask, but nobody waits there for the answer. */
  private hearAboutFile(remote: Remote, request: ForkFileRequest): void {
    if (this.stopped || this.remotes.get(remote.number) !== remote) return
    this.forkFiles.hear(remote.worker, request)
  }
  /** Each Worker finds it again, and each program that tries again. The page's owner hears it once. */
  private hearOfProblem(problem: Error): void {
    if (this.problems.has(problem.message)) return
    this.problems.add(problem.message)
    this.tellFailure(problem)
  }
  private hearAboutGraphics(remote: Remote, request: GraphicsRequest): void {
    if (this.stopped || this.remotes.get(remote.number) !== remote) return
    if (!("number" in request)) return this.desk.hear(request.graphics)
    this.send(remote, { graphics: this.desk.answer(request.graphics), number: request.number })
  }
  /** The Worker may have ended meanwhile, and its memory with it. */
  dropGraphics(worker: number, graphics: Gone): void {
    const remote = this.remotes.get(worker)
    if (remote && !this.stopped) this.send(remote, { graphics })
  }
  /** It runs nothing and never will. */
  private drop(remote: Remote): void {
    this.endWorker(remote)
    this.forkFiles.forget(remote.worker)
    if (this.remotes.get(remote.number) !== remote) return
    const { number } = remote
    this.remotes.delete(number)
    remote.settle(false)
    this.fail(startFailed(number), number)
    // It may not join later, even if it has not yet asked for its lock.
    this.kernel.allow(number, NO_BIRTH)
  }
  private send({ worker }: Remote, message: ToWorker, transfer?: Transferable[]): void {
    if (transfer) return worker.postMessage(message, transfer)
    worker.postMessage(message)
  }
  /** The compiler hasn't adopted the result. Send the numbered module back to it as well. */
  readonly compiler: Compiler = {
    compile: async (output, port, url, signal) => {
      // A lost home Worker gives up its number only after burial. A replacement can take the call as soon as it joins.
      for (let left = COMPILER_LOOKS; left > 0 && !this.remotes.has(this.anyNumber); left--) {
        if (this.isEnding || !this.lost.has(HOME)) break
        signal.throwIfAborted()
        await new Promise((resolve) => setTimeout(resolve, LOOK_MS))
      }
      return this.call<Compiled | StreamFailure>(
        "compileStream",
        [output, port, url, this.options.host.checked],
        undefined,
        this.anyNumber,
        signal,
        [port],
      )
    },
    share: (compiled) => this.share(compiled, NONE),
  }
  private share(compiled: Compiled, from: number, bytes?: Uint8Array): void {
    const { id, fork } = compiled
    const at = this.compiled.findIndex((known) => known.id === id)
    // It comes again when it has forked, with what others need to go on with a child.
    if (at >= 0 && copiesOf(this.compiled[at]!) >= copiesOf(compiled)) return
    this.programBytes.heard(id, fork !== undefined && !isWhole(compiled), bytes)
    // A failed send must not suppress a retry to Workers that haven't heard yet.
    this.tellOthers({ compiled }, from)
    this.compiled.splice(at < 0 ? this.compiled.length : at, 1, compiled)
  }
  private shareFile(compiledFile: CompiledFile, from: number): void {
    this.compiledFiles.add(compiledFile)
    this.tellOthers({ compiledFile }, from)
  }
  private tellOthers(message: ToWorker & ToLaneWorker, from: number): void {
    for (const remote of this.remotes.values()) {
      if (remote.number === from) continue
      this.send(remote, message)
      // It sleeps, and reads its messages when it is woken.
      if (remote.number === LANES) this.kernel.wakeWorker(remote.number)
    }
  }
  /** Compiles the program in a file for all Workers. Resolves also when that was not possible: its first start tries again. */
  async compileAhead(program: string | number): Promise<void> {
    await this.call("compileAhead", [program], undefined, this.anyNumber).catch(() => {})
  }
  /** One that is being ended may still ask for Workers, and nobody would end those. */
  private hearAboutRunner(remote: Remote, data: RunnerNews): void {
    if (this.stopped || this.remotes.get(remote.number) !== remote) return
    this.lanes!.hear(remote.worker, data)
  }
  private shareMemory(shared: KnownMemory, from: number): void {
    this.memories.push(shared)
    this.countPages(reservedFor(shared.most))
    for (const remote of this.remotes.values()) {
      if (remote.number === from) continue
      this.send(remote, { shared })
    }
  }
  /** The Worker has made it already. When something else has taken the room meanwhile, the page can only say so. */
  private countPages(pages: number): void {
    try {
      this.allowance.count(pages)
    } catch (error) {
      this.tellFailure(error)
    }
  }
  /**
   * End a Worker and its programs, also one that is still starting. `mark` it first, or let it stop anywhere. Its
   * number is free again afterwards.
   */
  async kill(number: number, mark = true): Promise<Burial> {
    const remote = this.remotes.get(number)!
    const { worker } = remote
    this.remotes.delete(number)
    this.burying.add(number)
    this.forkFiles.forget(worker)
    this.fail(workerEnded(number), number)
    remote.settle(true)
    if (number === LANES) this.lanes?.stop()
    try {
      return await this.bury(remote, mark)
    } catch (error) {
      // As when a table is broken. The end of the system ends only the Workers in the list, and this one has left that.
      this.endWorker(remote)
      throw error
    }
  }
  /** What needs the tables, and the lock. */
  private async bury(remote: Remote, mark: boolean): Promise<Burial> {
    const { number, lockName } = remote
    this.sayRoom()
    // A Worker looks at this once it has its lock. So whoever finds the lock free from here on has the proof: the Worker
    // is gone, or it never began and won't.
    this.kernel.allow(number, NO_BIRTH)
    const worker = { terminate: () => this.endWorker(remote) }
    if (!mark) worker.terminate()
    // The last save may still need this burial, and after that nobody does.
    const gone = this.holders.whenGone(lockName, this.watchEnd.signal)
    const target = { worker, number, gone }
    const burial = await (mark ? this.undertaker.condemn(target) : this.undertaker.find(target))
    // Only now is nothing held by it any more, neither a buffer nor a mapping of its programs.
    this.mapped?.wake()
    // Not when something failed: then nobody knows what the Worker still does, and its number stays out of use.
    this.burying.delete(number)
    this.startMissing()
    return burial
  }
  /**
   * The browser can end a Worker without telling anybody, as when memory is short. Its Web Lock is free then, and only then as long as
   * the page hasn't ended it. Its programs end with it, whoever waits in the queue goes on, and another Worker takes its place.
   */
  private async watchOver(remote: Remote): Promise<void> {
    const { number, lockName } = remote
    try {
      await this.holders.whenGone(lockName, this.ended.signal)
      if (this.isEnding || this.remotes.get(number) !== remote) return
      if (number === HOME || number === LANES) this.lost.add(number)
      const error = new Error(`Worker ${number} has ended by itself, and its programs with it`)
      this.tellSetback(this.starts.lost(error))
      // Whoever heard of it may have ended this system.
      if (!this.isEnding) await this.kill(number)
    } catch (error) {
      if (!this.isEnding) this.tellFailure(error)
    }
  }
  private freeNumber(): number {
    let number = HOME
    while (this.remotes.has(number) || this.burying.has(number)) number++
    return number
  }
  /** Start Workers when processes wait for one, and end those that have had nothing to do for long. */
  private async watch(): Promise<void> {
    const { words, broken } = this.kernel
    while (!this.stopped) {
      const now = Atomics.load(words, G.Demand)
      // A Worker that finds a broken table wakes this page, and says nothing else.
      if (broken.found()) return
      // Also when nobody has asked: there may have been no room when somebody did.
      this.startMissing()
      this.endResting()
      this.pending.look()
      this.lookAtLanes()
      await changeOrLook(words, G.Demand, now, LOOK_MS)
    }
  }
  /** One for each process in the queue, or a spare one, and those that were lost. All start at the same time. */
  private startMissing(): void {
    if (!this.starts.isPossible || this.isEnding) return
    // The pause after a failed start may just have ended. Until programs hear of that, they share Workers and ask for none.
    this.sayRoom()
    if (this.lacks(LANES)) this.startOrPause(LANES).catch(unlessTold)
    const free = this.limit - this.count
    const needed = Math.max(Number(this.lacks(HOME)), this.kernel.missingWorkers(this.starting))
    const missing = Math.min(free, needed)
    for (let i = 0; i < missing; i++) this.startOne().catch(unlessTold)
  }
  /** Also when no program waits for it. */
  private lacks(number: number): boolean {
    return this.lost.has(number) && !this.remotes.has(number) && !this.burying.has(number)
  }
  private async startOne(): Promise<void> {
    const number = this.freeNumber()
    const asked = performance.now()
    this.starting++
    try {
      if (await this.startOrPause(number)) this.added.push(performance.now() - asked)
    } finally {
      this.starting--
    }
    // It was ended before it could take anything, so somebody still needs one.
    if (!this.remotes.has(number)) this.startMissing()
  }
  /**
   * Starts what programs with an adapter need. A page has none of that before the first one. When that start fails, the next program
   * tries again. Once the Worker was there it is one of those that come back by themselves, see `lost`.
   */
  openLanes(): Promise<Lanes> {
    if (this.opening) return this.opening
    this.opening = this.startLanes()
    this.opening.catch(() => (this.opening = undefined))
    return this.opening
  }
  private async startLanes(): Promise<Lanes> {
    if (this.needsReload) throw this.needsReload
    this.lanes ??= await this.loadLanes()
    try {
      await this.startNeeded(LANES)
    } catch (error) {
      const failure = this.withoutLanes(error)
      if (!this.isEnding) this.tellFailedStart(failure)
      throw failure
    }
    if (this.isEnding) throw this.givenUp
    return this.lanes
  }
  /** A module from another build is of no use to the next start either. */
  private withoutLanes(error: unknown): unknown {
    const { core } = this.options
    if (!(error instanceof WebAssembly.LinkError)) return error
    this.lanes = undefined
    return loadFailure(core, error, LANES_FILE)
  }
  /** No Worker has failed when a file is missing, so the others start without a pause. */
  private async loadLanes(): Promise<Lanes> {
    const { kernel, bell, options, startLimit, locks, pageLock } = this
    const { core, counted, runners: spare, laneSpins: spins, laneHanding: handing } = options
    const { onError = console.error } = options
    const { adapted } = new SystemImage(this.image)
    const { signal } = this.ended
    const how = { signal, startLimit }
    const own = {
      source: options.sources.runner,
      counted,
      locks,
      pageLock,
      startLimit: options.startLimit,
      onNeedsReload: (error: unknown) => this.tellFailure(error),
      ended: signal,
    }
    try {
      const [{ Lanes }, module] = await loadForLanes(core, () => import("./lanes.ts"), how)
      return new Lanes({ ...own, kernel, bell, adapted, module, spare, spins, handing, onError })
    } catch (error) {
      if (this.isEnding) throw this.givenUp
      this.tellFailure(error)
      throw error
    }
  }
  /** False when it could not be started. Whoever needs it still does after the pause. */
  private async startOrPause(number: number): Promise<boolean> {
    const wasLost = this.lost.delete(number)
    try {
      await this.start(number)
      return true
    } catch (error) {
      if (this.isEnding) return false
      if (wasLost) this.lost.add(number)
      this.tellFailedStart(error)
      return false
    }
  }
  private tellFailedStart(error: unknown): void {
    // A file from another build says nothing about the next Worker, as one that is missing doesn't.
    if (error instanceof NeedsReload || error instanceof RuntimeFileError) this.tellFailure(error)
    else this.tellSetback(this.starts.failed(error))
  }
  private tellSetback(news: unknown): void {
    this.sayRoom()
    if (news !== undefined) this.tellFailure(news)
  }
  /** No program can be ended without the Worker that answers lanes. If it does not come back, its programs end with it, and a new one starts. */
  private lookAtLanes(): void {
    this.lanes?.look()
    if (!this.remotes.get(LANES)?.works) return
    const now = performance.now()
    const pid = this.kernel.dyingIn(LANES)
    if (pid === NONE || pid !== this.dying.pid) this.dying = { pid, looks: 0, at: now }
    if (pid === NONE || now - this.dying.at < LOOK_MS) return
    this.dying = { pid, looks: this.dying.looks + 1, at: now }
    if (this.dying.looks < DEAF_LOOKS) return
    this.lost.add(LANES)
    this.kill(LANES).catch(unlessTold)
  }
  /** Programs go on in the Workers that there are. */
  private tellFailure(error: unknown): void {
    const { onNeedsReload, onError = console.error } = this.options
    if (!(error instanceof NeedsReload)) return onError(error)
    // Each Worker that starts now finds that out.
    if (this.needsReload) return
    this.needsReload = error
    this.starts.giveUp()
    this.keeperStarts.giveUp()
    this.sayRoom()
    onNeedsReload?.(error)
  }
  private endResting(): void {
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
        this.endIfResting(remote).catch(unlessTold)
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
    const isRetired = await this.kernel.whenFree(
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
    signal?: AbortSignal,
    transfer?: Transferable[],
  ): Promise<T> {
    if (this.stopped) return Promise.reject(this.givenUp)
    const remote = this.remotes.get(number)
    if (!remote) return Promise.reject(new Error(`there is no Worker ${number} now`))
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (remote.works) return this.postCall(remote, op, args, onText, transfer)
    // The replacement can receive messages while it still waits for its Web Locks.
    return unlessAborted(remote.ready, signal).then((hasStarted) => {
      if (this.stopped) throw this.givenUp
      signal?.throwIfAborted()
      if (!hasStarted) throw startFailed(number)
      if (!remote.works || this.remotes.get(number) !== remote) throw workerEnded(number)
      return this.postCall<T>(remote, op, args, onText, transfer)
    })
  }
  private postCall<T>(
    remote: Remote,
    op: string,
    args: readonly unknown[],
    onText?: (text: string) => void,
    transfer?: Transferable[],
  ): Promise<T> {
    const id = this.nextId++
    const { promise, resolve, reject } = Promise.withResolvers<T>()
    this.waiting.set(id, { number: remote.number, resolve, reject, onText })
    try {
      this.send(remote, { id, op, args }, transfer)
    } catch (error) {
      this.waiting.delete(id)
      reject(error)
    }
    return promise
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
    return this.kernel
      .describe()
      .concat(
        [
          `LOCK ${w[Head.LOCK]}`,
          `DISK_WAKE ${w[Head.DISK_WAKE]}`,
          `DISK_IDLE ${w[Head.DISK_IDLE]}`,
          `SYNC_WANT ${w[Head.SYNC_WANT]}`,
          `SYNC_DONE ${w[Head.SYNC_DONE]}`,
          `COMMITS ${w[Head.COMMITS]}`,
        ],
        this.lanes?.describe() ?? [],
      )
      .join("\n")
  }
  /** It was given up without the lock, which nobody gives back any more. A disk Worker that somebody else brought may wait for it for good, so its owner has to end it. */
  isCutShort = false
  /** On a failed stop, before teardown makes even a healthy Worker look lost. */
  private diskFailure: string | undefined
  get saveFailure(): string {
    if (this.isCutShort) return STUCK_AT_END
    return this.diskFailure ?? "The last save was not confirmed."
  }
  /** What a call says that comes too late. */
  private get givenUp(): Error {
    return this.kernel.broken.error ?? new Error(GIVEN_UP)
  }
  /** Whatever a program still asks for, no Worker is started for it. */
  private get isEnding(): boolean {
    return this.stopped || this.options.signal?.aborted === true
  }
  /**
   * Each Worker for programs is ended before anybody hears of it, also one that has the lock. One that is being ended already goes with
   * the next look of `kill`. The disk Worker saves nothing more by itself.
   */
  private endBroken(error: Error): void {
    this.endAtOnce(true)
    this.stop().catch(unlessTold)
    this.options.onBroken?.(error)
    this.tellFailure(error)
  }
  /**
   * Give everything up. No Worker that was told to stop can change anything, so nobody waits until the browser has ended them.
   * Only the volume has to be saved and closed, and that has a limit. Answers whether it was. If so, `whenSaved` is called while the disk
   * Worker still has its Web Lock: another page waits for that one before it tells what this page has lost.
   */
  stop(whenSaved = (): void => {}): Promise<boolean> {
    return (this.stopping ??= this.giveUp(whenSaved))
  }
  /** What goes wrong there doesn't hide why the start failed. */
  async stopFailedStart(): Promise<void> {
    const { onError = console.error } = this.options
    await this.stop().catch(unlessTold).catch(onError)
  }
  private async giveUp(whenSaved: () => void): Promise<boolean> {
    try {
      const isSaved = await this.saveLast()
      // Nothing after this can still lose a change. Whoever has lost the volume was told so.
      if (isSaved && this.loss === undefined) whenSaved()
      return isSaved
    } finally {
      this.undertaker.stopWaiting()
      this.watchEnd.abort()
      const isFree = this.own?.end()
      this.pageLock.release()
      void endMemory(this.options.counted, this.holders, this.buffers?.leave())
      // Else a start right after this one hears that somebody has the volume.
      await isFree
    }
  }
  /** Ends all that could still change something. Answers whether everything is saved after that. */
  private async saveLast(): Promise<boolean> {
    const { kernel, undertaker } = this
    this.stopped = undertaker.isEnding = true
    this.pending.stop()
    this.mapped?.stop()
    this.ended.abort()
    // Else `watch` finds out with its next look, and has a timer until then.
    Atomics.notify(kernel.words, G.Demand)
    // Nobody can tell what else is wrong in the tables. So nothing is saved from them, and nobody has to give the lock back.
    if (kernel.broken.found()) return false
    // Whoever has the lock finishes its change first. If it never does, what is in memory is not fit to be saved.
    let isWhole = false
    try {
      isWhole = await dismissAll(kernel)
      // One that still starts may not have its Web Lock yet, and could begin after the page has found that lock free.
      for (const number of this.remotes.keys()) kernel.allow(number, NO_BIRTH)
    } finally {
      // Without the lock nobody is marked. Whoever waits for it would take it from a marked Worker in the middle of its change.
      this.endAtOnce(!isWhole)
    }
    // Files that are only in memory end here, so there was nothing to save.
    if (!this.options.volume) return true
    // Nor does this system save anything for a disk Worker that somebody else brought.
    if (this.own) {
      this.inheritAll()
      isWhole ||= await dismissLate(kernel, this.options.saveLimitMs ?? SAVE_LIMIT_MS)
    }
    this.isCutShort = !isWhole
    const isSaved = isWhole && (await this.closeVolume())
    // The last save can be the first to find a broken table.
    kernel.broken.mustBeWhole()
    return isSaved
  }
  /**
   * All Workers were told to end. One of them can have the lock, or get it from another one, and each can hold a mapped file that isn't
   * saved. So each that is gone gives back what it had, and only the last save waits for that. One that `kill` ends is not in the list
   * any more, and does the same.
   */
  private inheritAll(): void {
    const { undertaker, holders, watchEnd } = this
    for (const { number, lockName } of this.remotes.values()) {
      const gone = holders.whenGone(lockName, watchEnd.signal)
      undertaker.inherit({ number, gone }).catch(unlessTold)
    }
  }
  private endAtOnce(isCutShort: boolean): void {
    this.isCutShort = isCutShort
    this.keeperEnd.abort()
    this.endWorkers()
  }
  private endWorkers(): void {
    for (const remote of this.remotes.values()) {
      const { worker, number, settle } = remote
      this.endWorker(remote)
      settle(true)
      this.forkFiles.forget(worker)
      this.fail(this.givenUp, number)
    }
    this.lanes?.stop()
  }
  /** The disk Worker saves, closes the file and gives its lock back, or whoever owns it had it do so before. */
  private async closeVolume(): Promise<boolean> {
    const { files, own } = this
    const { saveLimitMs = SAVE_LIMIT_MS } = this.options
    if (!own) return isAllSaved(files)
    await this.finishReaping()
    const saved = await own.close(files, saveLimitMs, this.diskGone)
    if (!saved) this.diskFailure = own.failure(files, this.kernel.words)
    return saved
  }
  /**
   * Deleted files are freed in steps, and each step is a change. What the last save doesn't have of that is left to whoever
   * opens the volume next. Nobody else is there any more, so only the lock could keep this from its end.
   */
  private async finishReaping(): Promise<void> {
    const { files } = this
    const late = Promise.withResolvers<void>()
    const timer = setTimeout(late.resolve, LAST_LOCK_MS)
    await Promise.race([files.reapLater(), late.promise])
    clearTimeout(timer)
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

/**
 * A Worker that was ended goes on for a moment, and in WebKit one that sleeps may stay for good. Its shared memory stays with it, so
 * it counts until the Worker's Web Lock is free. Nobody waits for that, and it can take forever, so nothing here refers to the system.
 */
async function endMemory(
  counted: CountedMemory | undefined,
  holders: TableHolders,
  settleBuffers?: (proven: boolean) => void,
): Promise<void> {
  if (!counted) return
  counted.stopFollowing()
  const proven = await holders.allGone()
  settleBuffers?.(proven)
  counted.end(proven)
}
/** Those of a start that has no system yet: only a volume has a disk Worker by then. */
function holdersOf(
  { volume, locks = navigator.locks }: SystemOptions,
  { name }: KeptLock,
): TableHolders {
  const holders = new TableHolders(locks)
  if (!volume) return holders
  // A disk Worker that failed to start was ended before anybody heard of that.
  holders.add(lifeLock(name))
  holders.ended(lifeLock(name))
  return holders
}
/**
 * What the system hears of its disk's lock. A refused answer is no end, but once the system stops nobody is told of it either. `gone`
 * ends after the last save, at `over`: nobody needs an answer then that the browser may never give, so whoever waits goes on. That is no
 * proof: `endMemory` looks at the request itself.
 */
async function whileNeeded(
  gone: Promise<void>,
  ended: AbortSignal,
  over: AbortSignal,
): Promise<void> {
  try {
    await gone
  } catch (error) {
    if (!ended.aborted) throw error
    const never = new Promise<never>(() => {})
    await unlessAborted(never, over).catch(() => {})
  }
}

function tellBroken({ onBroken, onError = console.error }: SystemOptions, error: Error): void {
  onBroken?.(error)
  onError(error)
}

/** A failure before the System took ownership can race a disk that has already opened. */
function discardOpening(
  options: FullOptions,
  pageLock: KeptLock,
  opening: Promise<OpenFiles> | undefined,
  cancel: AbortController | undefined,
): void {
  cancel?.abort()
  // An externally supplied Worker stays with its owner.
  const ended = Promise.resolve(opening)
    .then(
      (opened) => opened?.own?.end(),
      () => {},
    )
    .catch(options.onError ?? console.error)
  // A free lock is no proof before that: the disk Worker could still take it.
  void ended.then(() => endMemory(options.counted, holdersOf(options, pageLock)))
}
function duringOpen(cancel: AbortController, signal?: AbortSignal): AbortSignal {
  return signal ? AbortSignal.any([signal, cancel.signal]) : cancel.signal
}

interface OpenFiles {
  /** Only a page's own one is ended by its system. */
  readonly own?: OwnDisk
  readonly brought?: Worker
}
/** Mounts the volume, or makes an empty file system in memory. Before that nobody may use the store. */
async function openFiles(
  memory: SharedArrayBuffer,
  at: KernelLayout,
  { entries }: ImageData,
  options: LoadedOptions,
  pageLock: KeptLock,
  bell: BellOf,
): Promise<OpenFiles> {
  const { volume, checkpointAt } = options
  const memoryPages = memoryLimit(options)
  if (!volume) {
    formatInMemory(memory, at, memoryPages)
    return {}
  }
  const setup: DiskSetup = {
    version: TABLES_VERSION,
    memory,
    at,
    name: volume,
    life: pageLock.name,
    checkpointAt,
    memoryPages,
    bell,
    core: options.host.core,
    programs: oneInEach(entries.flatMap(({ paths }) => paths)),
  }
  if (options.startDisk) return { brought: await options.startDisk(setup) }
  const { patience = PATIENT } = options
  const start = { ...options, source: options.sources.disk }
  const own = await startOwnDisk({ ...setup, patience }, start)
  return { own }
}
