import { DISKFS_OPFS_ROOT, WORKSPACE_CATALOG_DIR } from "../../../vfs/diskfs/opfs-layout.ts"
import { workspaceLockName } from "../../../vfs/diskfs/workspace-lock.ts"
import {
  ActorKilledError,
  Browser,
  Engine,
  StepFate,
  StorageCall,
  TICKS_PER_MS,
  type Actor,
  type Program,
  type StorageStep,
  type StorageWatch,
  type Tick,
  type World,
} from "../simulator.ts"
import type * as ioProgram from "./io-program.ts"
import type * as kernelProgram from "./kernel-worker-program.ts"
import type { Failure, Outcome } from "./outcome.ts"
import { StorageRules } from "./storage-rules.ts"

/** An operation only fails when something went wrong that explains it, and never once all is calm. */
export const EXPLAINED_FAILURES = "opfs.failures-are-explained"

export const SiteWitness = {
  /** A page gave up on a file that stayed held for longer than its budget. */
  GAVE_UP: "opfs.gave-up-on-a-held-file",
  /** A page could not prove that its Worker had stopped. */
  UNPROVEN: "opfs.worker-stop-was-unproven",
} as const

/** How soon the browser stops a Worker and frees what it held. */
export const Pace = {
  PROMPT: "prompt",
  /** Any time within the handoff budget. */
  LATE: "late",
  /** A file stays held for longer than anyone waits for it. */
  STUCK: "stuck",
  /** Some terminated Workers go on for longer than anyone waits for their end. */
  WITHHELD: "withheld",
} as const
export type Pace = (typeof Pace)[keyof typeof Pace]

const ms = (times: readonly number[]) => times.map((time) => time * TICKS_PER_MS)

const UNLOCKS: Readonly<Record<Pace, readonly Tick[]>> = {
  [Pace.PROMPT]: ms([0]),
  [Pace.LATE]: ms([0, 5, 900, 4000, 8000]),
  [Pace.STUCK]: ms([0, 0, 25_000]),
  [Pace.WITHHELD]: ms([0]),
}
const STOPS: Readonly<Record<Pace, readonly Tick[]>> = {
  [Pace.PROMPT]: ms([0]),
  [Pace.LATE]: ms([0, 5, 90, 900, 4000]),
  [Pace.STUCK]: ms([0]),
  [Pace.WITHHELD]: ms([0, 0, 60_000]),
}

/** Longer than any file stays held and any Worker goes on. */
const QUIET_MS = 70_000
/** Whatever goes wrong, an operation answers by then. */
const ANSWER_MS = 1_800_000
/** One in this many writes finds no room, in a seed that has such writes at all. */
const FULL_ODDS = 60
/** How much of such a write Firefox still puts in the file, without failing it. */
const SHORT_BYTES = [0, 0, 100]

/** Whom a crash takes. */
export const Victim = {
  /** The client that asks for the step, in the middle of it. */
  CLIENT: "client",
  /** Its page, and the page's Workers soon after. */
  PAGE: "page",
  /** The kernel Worker of its page, if there is one. */
  KERNEL: "kernel",
  /** Nobody: the site's data is cleared instead. */
  DATA: "data",
  /**
   * Nobody: another script of the site steals the locks by which a page can tell that a Worker of
   * its own is gone.
   */
  PROOF: "proof",
} as const
export type Victim = (typeof Victim)[keyof typeof Victim]

/** Which storage steps a crash counts. */
export const Counted = {
  EVERY: "every",
  /** Only those that may change a file, a few of which decide what a crash leaves behind. */
  CHANGES: "changes",
  /** Only those that make or remove a file or a directory. */
  NAMES: "names",
  /** Only those that find the file with another client, and are tried again. */
  REFUSED: "refused",
  /** Only changes to the list of all workspaces, which is written in place. */
  CATALOG: "catalog",
  /** Only changes since a save was last promised: a few decide whether it was really kept. */
  PROMISED: "promised",
} as const
export type Counted = (typeof Counted)[keyof typeof Counted]

export interface Crash {
  readonly victim: Victim
  readonly counted: Counted
  /** The step at which it happens, counted from when the crash was planned. */
  readonly step: number
  /** How much of a write reaches the file, when the step is one. */
  readonly kept: number
}

/** What the names of the locks that prove a Worker's end have in common. */
const PROOF_LOCK = "-anchor-"

const GROWS: ReadonlySet<StorageCall> = new Set([StorageCall.WRITE, StorageCall.TRUNCATE])

function isNaming({ call, creates }: StorageStep): boolean {
  return call === StorageCall.REMOVE || creates === true
}

function isChange(step: StorageStep): boolean {
  return isNaming(step) || GROWS.has(step.call)
}

/** What happened so far that can make a page's operations fail. */
interface Trouble {
  /** Workers killed and storage calls failed under the page. */
  disturbed: number
  /** Another page, or a client of one that is gone, had a lock the page asked for. */
  lockedOut: number
}

/** Said by an error that a page has instead of the proof that its Worker is gone. */
const UNPROVEN = "is unproven"

/** Codes that name one trouble, and tell the user about it. */
export const FailureCode = {
  BUSY: "EBUSY",
  HANDOFF: "STORAGE_HANDOFF_TIMEOUT",
  IO: "EIO",
  MISSING: "ENOENT",
  CORRUPT: "CORRUPT_DISK",
  CANCELED: "ECANCELED",
  OWNER_LOST: "OWNER_LOST",
} as const

export interface SiteOptions {
  readonly engine: Engine
  readonly pace: Pace
  /** Whether a write may find no room now and then. */
  readonly fillsUp: boolean
}

/** What a suite hears from its site. */
export interface SiteEvents {
  cleared(): void
  /** A Worker of `page` changed the content of a file. */
  changed?(page: Actor): void
  /** An operation of `page` failed, and nothing explains it yet. Whether something soon does. */
  unexplained?(page: Actor): Promise<boolean>
}

/** One site in a simulated browser: its pages' Workers, what goes wrong with them, and the rules. */
export class Site implements StorageWatch {
  readonly browser: Browser
  private readonly rules: StorageRules
  private readonly troubles = new Map<Actor, Trouble>()
  /** The kernel Worker of each page that started one. */
  private readonly kernels = new Map<Actor, Actor>()
  /** Pages from before the site's data was cleared. */
  private readonly outdated = new Set<Actor>()
  /** Volumes that pages from before a clear made after it. */
  private readonly madeTooLate = new Set<string>()
  /** Pages that lost the locks which prove the end of a Worker. */
  private readonly robbed = new Set<Actor>()
  private pace: Pace
  private crash: Crash | undefined
  private faulty = false
  private calm = false
  private counted: StorageStep[] = []
  /** Whether a save was promised since the crash was planned. */
  private hasPromised = false
  /** The step at which the last crash happened. */
  crashedAt: StorageStep | undefined
  private doomed: StorageStep | undefined
  private pauses = 0

  constructor(
    private readonly world: World,
    private readonly io: Program<typeof ioProgram>,
    private readonly options: SiteOptions,
    private readonly events: SiteEvents,
  ) {
    this.pace = options.pace
    this.browser = new Browser(world, {
      engine: options.engine,
      storage: this,
      lockUnavailable: (_lock, client, other) => this.lockUnavailable(client, other),
      lockLetGo: (lock, client) => this.rules.lockLetGo(lock, client),
      unlockDelay: (client, path) => {
        this.rules.workerGone(client, path)
        return this.choose(`unlock ${path.split("/").at(-1)}`, UNLOCKS)
      },
      stopDelay: () => this.choose("stop", STOPS),
    })
    this.rules = new StorageRules(world, this.browser)
  }

  open<Exports>(id: string, program: Program<Exports>): Actor<Exports> {
    const page = this.browser.openPage(id, program)
    this.troubles.set(page as Actor, { disturbed: 0, lockedOut: 0 })
    return page
  }

  /** What the page passes as its source of OPFS I/O Workers. */
  ioWorkers(page: Actor): () => Worker {
    return this.workers(page, "io", this.io, (program, scope) => program.installOpfsIoWorker(scope))
  }

  /** What the page passes as its source of kernel Workers. */
  kernelWorkers(page: Actor, kernel: Program<typeof kernelProgram>): () => Worker {
    return this.workers(page, "kernel", kernel, (program, scope) => {
      this.kernels.set(page, this.world.running!)
      program.installVfsKernelWorker(scope)
    })
  }

  /** Start `program` in a new Worker of `page` each time the page asks for one. */
  workers<Exports>(
    page: Actor,
    role: string,
    program: Program<Exports>,
    start: (program: Exports, scope: MessagePort) => void,
  ): () => Worker {
    return () =>
      this.browser.startWorker(page, `${page.id}-${role}`, program, (exports, scope) =>
        start(exports, scope as unknown as MessagePort),
      ) as unknown as Worker
  }

  /** The steps the planned crash has counted, up to the one it happens at. */
  get steps(): readonly StorageStep[] {
    return this.counted
  }

  /** From now on writes may find no room, and `crash` happens at its step. */
  misbehave(crash: Crash): void {
    this.crash = crash
    this.crashedAt = undefined
    this.counted = []
    this.hasPromised = false
    this.faulty = this.options.fillsUp
  }

  /** A page heard that its save is kept. */
  promised(): void {
    if (this.crash?.counted !== Counted.PROMISED || this.crashedAt) return
    this.hasPromised = true
    this.counted = []
  }

  /** The user closes every page, and nothing new goes wrong until the next crash is planned. */
  closeAll(): void {
    this.world.note({ steps: this.counted.length, of: this.crash?.counted })
    this.crash = undefined
    this.faulty = false
    for (const page of this.troubles.keys()) this.browser.kill(page)
  }

  /** Nothing goes wrong any more, and nothing from before may make an operation fail. */
  async calmDown(): Promise<void> {
    this.closeAll()
    const { outlastsWaits } = this
    if (outlastsWaits || this.outdated.size > 0) await this.quiet()
    if (outlastsWaits) this.pace = Pace.LATE
    // All a user can do about it, and what the error asks for.
    this.browser.origin.opfs.restart()
    this.calm = true
  }

  /** Wait until the browser has stopped every Worker it was told to, and freed what they held. */
  quiet(): Promise<void> {
    return this.pause(QUIET_MS)
  }

  pause(time: number): Promise<void> {
    this.pauses += 1
    // Each in a queue of its own: events of one queue run in order, and a short pause of one tab would
    // wait for a long one of another.
    const queue = `pause:${this.pauses}`
    return new Promise((resolve) => {
      this.world.perform({ kind: "pause", queue, delay: time * TICKS_PER_MS, run: resolve })
    })
  }

  isOutdated(page: Actor): boolean {
    return this.outdated.has(page)
  }

  /** Whether what a Worker held may stay held for longer than anyone waits. */
  get outlastsWaits(): boolean {
    return this.pace === Pace.STUCK || this.withholdsExits
  }

  /** Whether a Worker that was told to stop may go on for longer than anyone waits. */
  get withholdsExits(): boolean {
    return this.pace === Pace.WITHHELD
  }

  /** Whether anything ever happened to `page` that may still make it fail. */
  isDisturbed(page: Actor): boolean {
    return this.isOutdated(page) || this.robbed.has(page) || this.troubleOf(page).disturbed > 0
  }

  /** Whether a Worker of another page still holds a file that `page` may want. */
  isKeptWaiting(page: Actor): boolean {
    return this.browser.heldFiles().some(({ client }) => this.browser.pageOf(client) !== page)
  }

  /** The names of the volumes the site has files for. */
  volumes(): readonly string[] {
    return this.roots().flatMap((root) => root.directoryNames)
  }

  /** Whether a page from before a clear made the volume called `name` after it. */
  isMadeTooLate(name: string): boolean {
    return this.madeTooLate.has(name)
  }

  /** The files of the volume called `name`, which has some. */
  volume(name: string) {
    const root = this.roots().find((each) => each.hasDirectory(name))
    return root!.peekDirectory(name)!
  }

  private roots() {
    const { opfs } = this.browser.origin
    const names = opfs.directoryNames.filter((name) => name.startsWith(DISKFS_OPFS_ROOT))
    return names.map((name) => opfs.peekDirectory(name)!)
  }

  /**
   * Run `operation` in `client`, a page or a Worker, and check that something explains its failure,
   * if it fails: what the site did to its page, or a code that is `expected`. Undefined when it
   * failed, or when the client died first.
   */
  async attempt<Exports, T>(
    client: Actor<Exports>,
    label: string,
    operation: (program: Exports) => Promise<Outcome<T>>,
    expected: (code: string) => boolean = () => false,
  ): Promise<T | undefined> {
    const page = this.browser.pageOf(client.name)
    const before = { ...this.troubleOf(page) }
    const call = this.world.call(client, label, operation)
    let outcome: Outcome<T>
    try {
      outcome = await this.world.within(label, ANSWER_MS, call)
    } catch (error) {
      if (error instanceof ActorKilledError) return undefined
      throw error
    }
    if ("value" in outcome) return outcome.value
    this.world.note({ failed: label, ...outcome.failure })
    const { code, message } = outcome.failure
    if (code === FailureCode.HANDOFF) this.world.sometimes(SiteWitness.GAVE_UP)
    if (message.includes(UNPROVEN)) this.world.sometimes(SiteWitness.UNPROVEN)
    const explained =
      expected(code) ||
      this.explains(page, outcome.failure, before) ||
      (await this.events.unexplained?.(page)) === true
    this.world.always(EXPLAINED_FAILURES, explained, `${label} failed with ${code}`, message)
    return undefined
  }

  asked(step: StorageStep): void {
    this.rules.asked(step)
    this.watchLateVolumes(step)
    const { crash } = this
    if (!crash || this.crashedAt || !this.isCounted(step, crash.counted)) return
    this.counted.push(step)
    if (this.counted.length === crash.step) this.strike(step, crash)
  }

  private isCounted(step: StorageStep, counted: Counted): boolean {
    if (counted === Counted.CHANGES) return isChange(step)
    if (counted === Counted.NAMES) return isNaming(step)
    if (counted === Counted.CATALOG)
      return isChange(step) && step.path.startsWith(WORKSPACE_CATALOG_DIR)
    if (counted === Counted.PROMISED) return this.hasPromised && isChange(step)
    return counted === Counted.EVERY || this.isRefused(step)
  }

  private isRefused({ client, call, path }: StorageStep): boolean {
    if (call !== StorageCall.OPEN && call !== StorageCall.REMOVE) return false
    const isHeld = (held: string) => held === path || held.startsWith(`${path}/`)
    return this.browser.heldFiles().some((held) => held.client !== client && isHeld(held.path))
  }

  fate(step: StorageStep): StepFate | undefined {
    if (step === this.doomed) {
      const page = this.browser.pageOf(step.client)
      this.disturb(page)
      if (this.kernels.get(page)?.name === step.client) this.rules.kernelDied(page)
      const isWrite = step.call === StorageCall.WRITE
      return { kind: StepFate.DIE, ...(isWrite ? { kept: this.crash!.kept } : {}) }
    }
    if (this.fillsUp(step)) return this.noRoom(step)
    if (step.call === StorageCall.WRITE) this.events.changed?.(this.browser.pageOf(step.client))
    return undefined
  }

  private watchLateVolumes({ client, creates, path }: StorageStep): void {
    const [root = "", volume] = path.split("/")
    if (!creates || volume === undefined || !root.startsWith(DISKFS_OPFS_ROOT)) return
    if (this.isOutdated(this.browser.pageOf(client))) this.madeTooLate.add(volume)
  }

  private fillsUp({ call, creates }: StorageStep): boolean {
    if (!this.faulty || !(GROWS.has(call) || creates === true)) return false
    return this.world.buggify("storage full", FULL_ODDS)
  }

  private noRoom({ client, call }: StorageStep): StepFate {
    this.disturb(this.browser.pageOf(client))
    if (this.options.engine === Engine.FIREFOX && GROWS.has(call)) {
      const kept = SHORT_BYTES[this.world.pick("short write", SHORT_BYTES.length)]!
      return { kind: StepFate.SHORT, kept }
    }
    const error = new DOMException("The quota has been exceeded.", "QuotaExceededError")
    return { kind: StepFate.FAIL, error }
  }

  private strike(step: StorageStep, { victim }: Crash): void {
    this.world.note({ crash: victim, at: step })
    this.crashedAt = step
    if (victim === Victim.CLIENT) {
      this.doomed = step
      return
    }
    const page = this.browser.pageOf(step.client)
    this.world.schedule("crash", 0, () => {
      if (victim === Victim.PAGE) return this.browser.kill(page)
      if (victim === Victim.KERNEL) return this.killKernel(page)
      if (victim === Victim.PROOF) return this.stealProof(page)
      this.clear()
    })
  }

  private killKernel(page: Actor): void {
    const kernel = this.kernels.get(page)
    // A page never notices a Worker that dies before it answered at all, as `docs/storage.md` says.
    if (!kernel?.alive || !this.holdsWorkspace(kernel)) return
    this.disturb(page)
    this.rules.kernelDied(page)
    this.browser.kill(kernel)
  }

  private holdsWorkspace(kernel: Actor): boolean {
    const { locks } = this.browser.origin
    const names = locks.heldNames().filter((name) => name.startsWith(workspaceLockName("")))
    return names.some((name) => this.browser.holderOf(name, kernel.name) === kernel.name)
  }

  private stealProof(page: Actor): void {
    if (!this.browser.stealLocks(page, PROOF_LOCK)) return
    this.robbed.add(page)
    // It keeps the locks of Workers whose end it cannot prove, and others wait for them until the
    // user closes it.
    this.world.schedule("close", QUIET_MS * TICKS_PER_MS, () => this.browser.kill(page))
  }

  private clear(): void {
    this.browser.clearSiteData()
    this.rules.cleared()
    for (const page of this.troubles.keys()) this.outdated.add(page)
    this.events.cleared()
  }

  private disturb(page: Actor): void {
    this.troubleOf(page).disturbed += 1
  }

  private lockUnavailable(client: string, other: string): void {
    const page = this.browser.pageOf(client)
    if (this.browser.pageOf(other) !== page) this.troubleOf(page).lockedOut += 1
  }

  private troubleOf(page: Actor): Trouble {
    return this.troubles.get(page)!
  }

  private explains(page: Actor, { code, message }: Failure, before: Trouble): boolean {
    if (this.calm) return false
    const now = this.troubleOf(page)
    if (this.isOutdated(page) || now.disturbed > before.disturbed) return true
    if (this.robbed.has(page)) return true
    if (this.browser.origin.opfs.originBroken) return true
    if (code === FailureCode.BUSY) return now.lockedOut > before.lockedOut
    if (this.withholdsExits && message.includes(UNPROVEN)) return true
    return this.outlastsWaits && (code === FailureCode.HANDOFF || code === FailureCode.IO)
  }

  private choose(stream: string, delays: Readonly<Record<Pace, readonly Tick[]>>): Tick {
    const options = delays[this.pace]
    return options[this.world.pick(stream, options.length)]! + this.world.transit()
  }
}
