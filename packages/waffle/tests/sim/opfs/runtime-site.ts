import {
  ActorKilledError,
  TICKS_PER_MS,
  type Actor,
  type Program,
  type World,
} from "../simulator.ts"
import type { Content } from "./content.ts"
import { ExpectedWorkspace, Presence } from "./expected-workspaces.ts"
import type * as guestProgram from "./guest-program.ts"
import type * as ioProgram from "./io-program.ts"
import type * as kernelProgram from "./kernel-worker-program.ts"
import { done, type Outcome } from "./outcome.ts"
import type * as runtimePage from "./runtime-page.ts"
import type { Charges, FilesystemWorkers } from "./runtime-page.ts"
import { FailureCode, Pace, Site, type Crash, type SiteOptions } from "./site.ts"
import { workspaceLockName } from "../../../vfs/diskfs/workspace-lock.ts"

export const RuntimeCheck = {
  /** A file holds what the filesystem promised to keep. */
  CONTENT: "runtime.content",
  /** A page only loses its filesystem to a crash, a clear or another page. */
  LOSS: "runtime.losses-are-explained",
  /** A page whose filesystem went to another page hears of it once the user is back. */
  TOLD: "runtime.losses-are-told",
  /** A hidden page holds no file and no lock of its workspace. */
  HIDDEN: "runtime.hidden-page-lets-go",
  /** A lane's memory comes back once its program is gone. */
  LANES: "runtime.lanes-are-refunded",
  /** A page that ended its filesystem has nothing of it left. */
  CLEAN: "runtime.nothing-is-left",
} as const

export const RuntimeWitness = {
  /** A page lost its filesystem to another while it was hidden. */
  SUPERSEDED: "runtime.superseded-while-hidden",
  /** An operation began before the page was hidden and ended after it came back. */
  HELD: "runtime.operation-waited-for-the-page",
} as const

export const Task = {
  WRITE: "write",
  READ: "read",
  DELETE_FILE: "delete-file",
  /** The same as `WRITE`, by a program in a Worker of its own. */
  GUEST_WRITE: "guest-write",
  GUEST_READ: "guest-read",
  /** The program ends in good order. */
  GUEST_END: "guest-end",
  /** The program's Worker dies. */
  GUEST_KILL: "guest-kill",
  /** The user leaves the page for a while, in the middle of a write. */
  AWAY: "away",
} as const
export type Task = (typeof Task)[keyof typeof Task]

export interface Command {
  readonly task: Task
  /** Which of two pages does it. */
  readonly tab: number
  /** Which file it is about, and what is written. */
  readonly pick: number
}

/** How a page goes in the end, if it is still there. */
export const End = { DISPOSE: "dispose", CLOSE: "close" } as const
export type End = (typeof End)[keyof typeof End]

export interface Life {
  readonly commands: readonly Command[]
  readonly crash: Crash
  readonly end: End
}

export interface Programs {
  readonly page: Program<typeof runtimePage>
  readonly kernel: Program<typeof kernelProgram>
  readonly io: Program<typeof ioProgram>
  readonly guest: Program<typeof guestProgram>
}

type Lost = (reason: string) => void

const NAME = "home"
const FILES = ["a", "b", "c"]
const SIZES = [1, 300, 5000, 20_000]
const TABS = 2
/** How long the user stays away: hardly, or longer than anything a hidden page does. */
const AWAY_MS = [5, 400, 30_000, 30_000]
/** A page without trouble has let go by then. */
const HIDDEN_MS = 30_000
/** A page that comes back knows by then whether its filesystem is still its own, and its Workers ended. */
const RETURN_MS = 80_000
/** A disposal's own limit and its waits for the proof that its Workers are gone, and some more. */
const DISPOSE_MS = 40_000
/** Said by a loss for a file that another Worker did not let go of in time. */
const STILL_HELD = "still held by another handle after the handoff budget"
/** A pool of idle lanes gives its memory back by then. */
const IDLE_MS = 120_000

interface Guest {
  readonly actor: Actor<typeof guestProgram>
  readonly worker: Worker
  readonly lane: number
}

type Page = Actor<typeof runtimePage>

/** One page, its filesystem and the program it runs. */
interface Tab {
  readonly page: Page
  guest: Guest | undefined
  /** Whether the page heard that its filesystem is gone. */
  lost: boolean
  hidden: boolean
  /** Another page, or a Worker that outlived one, could take the filesystem while this one was hidden. */
  contested: boolean
  /** Another page changed the filesystem that this one had. */
  superseded: boolean
  /** The page is ending its filesystem. */
  ending: boolean
}

/** Pages that share one filesystem, one after the other, and what it promised to keep. */
export class RuntimeSite {
  readonly site: Site
  private readonly expected = new ExpectedWorkspace(NAME, Presence.THERE)
  private readonly tabs = new Set<Tab>()
  /** Pages that have the filesystem or ask for it. */
  private readonly wanting = new Set<Page>()
  /** Whether a page had to erase a filesystem that nobody ever opened. */
  startedOver = false
  /** Whether a page ever opened the filesystem that is there now. */
  private formatted = false

  constructor(
    private readonly world: World,
    private readonly programs: Programs,
    private readonly options: SiteOptions,
  ) {
    this.site = new Site(world, programs.io, options, {
      cleared: () => {
        this.formatted = false
        for (const file of this.expected.files.values()) file.cleared()
      },
      changed: (page) => this.changed(page),
      unexplained: (page) => this.losesFilesystem(page),
    })
  }

  /**
   * An operation may fail a moment before its page hears that the filesystem is gone. Then the loss
   * has to be explained instead.
   */
  private async losesFilesystem(page: Actor): Promise<boolean> {
    await this.site.pause(RETURN_MS)
    return Array.from(this.tabs).some((tab) => tab.page === page && tab.lost)
  }

  private changed(page: Actor): void {
    for (const tab of this.tabs) tab.superseded ||= tab.page !== page
  }

  async live({ commands, crash, end }: Life): Promise<void> {
    this.site.misbehave(crash)
    const ids = Array.from({ length: TABS }, (_, tab) => tab)
    await Promise.all(
      ids.map(async (id) => {
        const mine = commands.filter(({ tab }) => tab === id)
        if (mine.length > 0) await this.spend(`tab${id}`, mine, end)
      }),
    )
    this.site.closeAll()
  }

  /** One page from its start to its end. */
  private async spend(id: string, commands: readonly Command[], end: End): Promise<void> {
    const tab = await this.open(id)
    if (tab) {
      for (const command of commands) await this.run(tab, command)
      if (end === End.DISPOSE) await this.dispose(tab)
      this.close(tab)
    }
  }

  /** The user comes back once more, nothing goes wrong, and all of it works. */
  async finish(): Promise<void> {
    await this.site.calmDown()
    // The first may only find out that it has to start over.
    const tab = (await this.open("tab0")) ?? (await this.open("tab0"))
    // Any other boot that failed has ended the run.
    if (!tab) throw new Error("The site opens no filesystem")
    await this.read(tab)
    await this.write(tab, 0)
    await this.stayAway(tab, HIDDEN_MS)
    await this.write(tab, 5)
    await this.checkLanes(tab)
    await this.read(tab)
    await this.dispose(tab)
    await this.checkClean(tab)
  }

  private async open(id: string): Promise<Tab | undefined> {
    const page = this.site.open(id, this.programs.page)
    this.wanting.add(page)
    const tab: Tab = {
      page,
      guest: undefined,
      lost: false,
      hidden: false,
      contested: false,
      superseded: false,
      ending: false,
    }
    const workers = {
      kernel: this.site.kernelWorkers(page as Actor, this.programs.kernel),
      opfsIo: this.site.ioWorkers(page as Actor),
    }
    for (const other of this.tabs) other.contested = true
    if (await this.boot(tab, workers, (reason) => this.onLost(tab, reason))) {
      this.formatted = true
      this.tabs.add(tab)
      return tab
    }
    this.close(tab)
    return undefined
  }

  private async boot({ page }: Tab, workers: FilesystemWorkers, lost: Lost): Promise<boolean> {
    let torn = false
    const boot = async (program: typeof runtimePage) =>
      done(await program.boot(NAME, workers, lost))
    const booted = await this.site.attempt(page, "boot", boot, (code) => {
      torn = code === FailureCode.CORRUPT && !this.formatted
      return torn
    })
    if (!torn) return booted === true
    this.startedOver = true
    await this.site.attempt(page, "erase", async (program) =>
      done(await program.erase(NAME, workers.opfsIo)),
    )
    return false
  }

  private close(tab: Tab): void {
    this.tabs.delete(tab)
    this.wanting.delete(tab.page)
    this.site.browser.kill(tab.page as Actor)
  }

  private onLost(tab: Tab, reason: string): void {
    const holder = this.site.browser.holderOf(workspaceLockName(NAME), tab.page.name)
    this.world.note({ lost: tab.page.name, reason, holder: holder ?? "nobody" })
    if (reason.startsWith("superseded")) this.world.sometimes(RuntimeWitness.SUPERSEDED)
    const contested = tab.hidden && tab.contested
    // A page that ends its filesystem stops waiting for a Worker that never seems to end.
    const gaveUp = tab.ending && this.site.withholdsExits
    // A page that comes back waits for the files of the last one, but not for ever.
    const isKeptOut = reason.includes(STILL_HELD) && this.site.outlastsWaits
    const isDisturbed = this.site.isDisturbed(tab.page as Actor)
    const explained = contested || gaveUp || isKeptOut || isDisturbed
    this.world.always(RuntimeCheck.LOSS, explained, "a page lost its filesystem", reason)
    tab.lost = true
  }

  private async run(tab: Tab, { task, pick }: Command): Promise<void> {
    if (!tab.page.alive) return
    if (task === Task.WRITE) return this.write(tab, pick)
    if (task === Task.READ) return this.read(tab)
    if (task === Task.DELETE_FILE) return this.deleteFile(tab, FILES[pick % FILES.length]!)
    if (task === Task.GUEST_WRITE) return this.guestWrite(tab, pick)
    if (task === Task.GUEST_READ) return this.guestRead(tab, FILES[pick % FILES.length]!)
    if (task === Task.GUEST_END) return this.endGuest(tab)
    if (task === Task.GUEST_KILL) return this.killGuest(tab)
    let writing = true
    const write = pick % 2 === 0 ? this.write(tab, pick) : this.guestWrite(tab, pick)
    const held = write.finally(() => (writing = false))
    await this.stayAway(tab, AWAY_MS[pick % AWAY_MS.length]!, () => {
      if (writing) this.world.sometimes(RuntimeWitness.HELD)
    })
    return held
  }

  /** Whether `tab` may fail with any error, also from work it did in the background. */
  private isOff(tab: Tab): boolean {
    return tab.lost || tab.superseded || this.site.isDisturbed(tab.page as Actor)
  }

  /** Run `operation` in `client`, the page of `tab` or its program. */
  private async attempt<Exports, T>(
    tab: Tab,
    client: Actor<Exports>,
    label: string,
    operation: (program: Exports) => Promise<Outcome<T>>,
    expected: (code: string) => boolean = () => false,
  ): Promise<T | undefined> {
    let isLost = false
    const found = await this.site.attempt(client, label, operation, (code) => {
      isLost = code === FailureCode.OWNER_LOST
      return isLost || this.isOff(tab) || expected(code)
    })
    if (isLost) await this.checkTold(tab)
    return found
  }

  /** `tab` lost its filesystem, or will find out that it did. */
  private async checkTold(tab: Tab): Promise<void> {
    if (!tab.lost) await this.site.pause(RETURN_MS)
    if (!tab.page.alive) return
    this.world.always(RuntimeCheck.TOLD, tab.lost, "a page was not told that it lost its files")
  }

  private contentOf(pick: number): Content {
    return { byte: 1 + (pick % 250), size: SIZES[pick % SIZES.length]! }
  }

  /** A change that `promised` is told of the moment the filesystem has promised to keep it. */
  private async change<Exports>(
    tab: Tab,
    client: Actor<Exports>,
    task: Task,
    { file, content }: { readonly file: string; readonly content: Content | undefined },
    operation: (program: Exports, promised: () => void) => Promise<Outcome<void>>,
  ): Promise<void> {
    const change = this.expected.write(file, content)
    const promised = () => {
      if (!this.site.isOutdated(tab.page as Actor)) change.promised()
      this.site.promised()
    }
    await this.attempt(tab, client, task, (program) => operation(program, promised))
    change.ended()
  }

  private write(tab: Tab, pick: number): Promise<void> {
    const file = FILES[pick % FILES.length]!
    const content = this.contentOf(pick)
    return this.change(tab, tab.page, Task.WRITE, { file, content }, (program, promised) =>
      program.write(file, content, promised),
    )
  }

  private deleteFile(tab: Tab, file: string): Promise<void> {
    const gone = { file, content: undefined }
    return this.change(tab, tab.page, Task.DELETE_FILE, gone, (program, promised) =>
      program.deleteFile(file, promised),
    )
  }

  private async read(tab: Tab): Promise<void> {
    const found = await this.attempt(tab, tab.page, Task.READ, (program) => program.read(FILES))
    if (found) this.checkContent(tab, FILES, found)
  }

  /** A page that lost its filesystem may still answer with what it remembers. */
  private checkContent(
    tab: Tab,
    files: readonly string[],
    found: Readonly<Record<string, string>>,
  ): void {
    if (tab.lost || tab.superseded || this.site.isOutdated(tab.page as Actor)) return
    const mismatch = this.expected.mismatch(found, files)
    this.world.always(RuntimeCheck.CONTENT, !mismatch, "a file lost what it held", mismatch)
  }

  /** Hide the page for `time`, and check that a hidden page lets go of what others may want. */
  private async stayAway(tab: Tab, time: number, onReturn = () => {}): Promise<void> {
    const { browser } = this.site
    if (!tab.page.alive) return
    tab.hidden = true
    // A Worker that waits for the lock is given it even after its page closed, until its thread ends.
    tab.contested = this.wanting.size > 1 || browser.hasOrphans
    browser.tellPage(tab.page as Actor, (page) => page.setVisibility("hidden"))
    await this.site.pause(time)
    if (time >= HIDDEN_MS) this.checkLetGo(tab)
    if (!tab.page.alive) return
    onReturn()
    browser.tellPage(tab.page as Actor, (page) => page.setVisibility("visible"))
    await this.site.pause(RETURN_MS)
    if (tab.superseded) await this.checkTold(tab)
    tab.hidden = false
  }

  private checkLetGo(tab: Tab): void {
    const page = tab.page as Actor
    if (!page.alive || tab.lost || this.site.isDisturbed(page)) return
    const { browser } = this.site
    const holder = browser.holderOf(workspaceLockName(NAME), page.name)
    const locked = holder !== undefined && browser.pageOf(holder) === page
    const files = browser.heldFiles().filter(({ client }) => browser.pageOf(client) === page)
    const detail = `${locked ? "the lock, " : ""}${files.map(({ path }) => path).join(", ")}`
    const free = !locked && files.length === 0
    this.world.always(RuntimeCheck.HIDDEN, free, "a hidden page holds its workspace", detail)
  }

  private async guestOf(tab: Tab): Promise<Guest | undefined> {
    if (tab.guest?.actor.alive) return tab.guest
    tab.guest = undefined
    const started = Promise.withResolvers<Actor<typeof guestProgram>>()
    const page = tab.page as Actor
    const start = this.site.workers(page, "guest", this.programs.guest, (program, scope) => {
      started.resolve(this.world.running as Actor<typeof guestProgram>)
      program.serve(scope)
    })
    let worker: Worker | undefined
    const lane = await this.attempt(tab, tab.page, "attach", (program) => {
      worker = start()
      return program.attach(worker)
    })
    if (lane === undefined) return undefined
    tab.guest = { worker: worker!, lane, actor: await started.promise }
    return tab.guest
  }

  private async guestWrite(tab: Tab, pick: number): Promise<void> {
    const guest = await this.guestOf(tab)
    if (!guest) return
    const file = FILES[pick % FILES.length]!
    const content = this.contentOf(pick)
    await this.change(tab, guest.actor, Task.GUEST_WRITE, { file, content }, (program, promised) =>
      program.save(file, content, promised),
    )
  }

  private async guestRead(tab: Tab, file: string): Promise<void> {
    const guest = await this.guestOf(tab)
    if (!guest) return
    let missing = false
    const read = (program: typeof guestProgram) => program.read(file)
    const found = await this.attempt(tab, guest.actor, Task.GUEST_READ, read, (code) => {
      missing = code === FailureCode.MISSING
      return missing
    })
    if (missing) this.checkContent(tab, [file], {})
    if (found !== undefined) this.checkContent(tab, [file], { [file]: found })
  }

  private async endGuest(tab: Tab): Promise<void> {
    const { guest } = tab
    if (!guest?.actor.alive) return
    await this.unlessKilled(this.world.call(guest.actor, "end", (program) => program.end()))
    await this.attempt(tab, tab.page, "quiesce", (program) => program.quiesce(guest.lane))
    await this.stopGuest(tab, guest)
    await this.releaseLane(tab, guest)
  }

  private async killGuest(tab: Tab): Promise<void> {
    const { guest } = tab
    if (!guest?.actor.alive) return
    await this.stopGuest(tab, guest)
    await this.attempt(tab, tab.page, "reap", (program) => program.reap(guest.lane))
    await this.releaseLane(tab, guest)
  }

  private async stopGuest(tab: Tab, { actor, worker }: Guest): Promise<void> {
    tab.guest = undefined
    await this.unlessKilled(this.world.call(tab.page, "terminate", () => worker.terminate()))
    while (actor.alive) await this.site.pause(100)
  }

  /** The kernel let go of the lane and its Worker is gone, so its memory can go. */
  private async releaseLane(tab: Tab, { lane }: Guest): Promise<void> {
    const release = (program: typeof runtimePage) => program.releaseLane(lane)
    await this.unlessKilled(this.world.call(tab.page, "release", release))
  }

  private async unlessKilled(call: Promise<unknown>): Promise<void> {
    try {
      await call
    } catch (error) {
      if (!(error instanceof ActorKilledError)) throw error
    }
  }

  /** Run a program to its end twice, once by its own will, and compare what the page pays for. */
  private async checkLanes(tab: Tab): Promise<void> {
    const before = await this.charged(tab)
    await this.guestWrite(tab, 2)
    await this.endGuest(tab)
    await this.guestWrite(tab, 3)
    await this.killGuest(tab)
    await this.site.pause(IDLE_MS)
    const after = await this.charged(tab)
    const detail = `${after.bytes} bytes after ${before.bytes}: ${after.labels}`
    const refunded = after.bytes === before.bytes
    this.world.always(RuntimeCheck.LANES, refunded, "a lane still costs memory", detail)
  }

  private charged({ page }: Tab): Promise<Charges> {
    return this.world.call(page, "charges", (program) => program.charges())
  }

  private async dispose(tab: Tab): Promise<void> {
    if (!tab.page.alive) return
    tab.ending = true
    // A disposal waits for no other Worker, and tells what it could not save without that.
    const isKeptWaiting = this.site.isKeptWaiting(tab.page as Actor)
    const disposing = this.attempt(
      tab,
      tab.page,
      "dispose",
      (program) => program.dispose(),
      (code) => isKeptWaiting && code === FailureCode.CANCELED,
    )
    await this.world.within("dispose", DISPOSE_MS, disposing)
  }

  private async checkClean(tab: Tab): Promise<void> {
    const actor = tab.page as Actor
    await this.site.pause(IDLE_MS)
    const charges = await this.charged(tab)
    const { ports, timers, waiters } = this.world.resources(actor)
    const left = {
      ports,
      timers,
      waiters,
      workers: this.site.browser.workersOf(actor).filter((worker) => worker.alive).length,
      storage: this.site.browser.holding(actor) ? 1 : 0,
      bytes: charges.inUse,
    }
    const kept = Object.entries(left).filter(([, count]) => count > 0)
    const detail = kept.map(([what, count]) => `${count} ${what}`).join(", ")
    this.world.note({ kept: detail, charged: charges.labels })
    this.world.always(RuntimeCheck.CLEAN, kept.length === 0, "a page keeps what it used", detail)
  }
}
