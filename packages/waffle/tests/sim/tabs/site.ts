/** The site's tabs, and all that people and the browser do to them. */
import { PresenceRole as Role, type PresenceState } from "../../../kernel/page/types/tabs.ts"
import {
  type Actor,
  ActorKilledError,
  type FakeLocks,
  type Program,
  TICKS_PER_MS,
  type World,
} from "../engine.ts"
import { Browser, Engine, isChromium, type Worker } from "./browser/browser.ts"
import type * as diskProgram from "./disk-program.ts"
import { FILES_GONE, TabsRule as Rule, TabsWitness as Witness } from "./names.ts"
import { type DiskSetup, type PageSetup, WORKSPACE } from "./protocol.ts"
import { LOOK_MS, Rules } from "./rules.ts"
import { type PageProgram, Tab, type TabKind } from "./tab.ts"
import { type TimeOf, TIMES_MS } from "./times.ts"

export type DiskProgram = typeof diskProgram
export interface Programs {
  readonly page: Program<PageProgram>
  /** The same with a later version of the messages. */
  readonly newerPage: Program<PageProgram>
  readonly disk: Program<DiskProgram>
}

/** Leaving can wait for a disk Worker that was ended, for its lock and for one more look, and first for a page that is busy for 7 s. */
const LEAVE_MS = 22_000
/** What a page that has left still does: it waits for the locks of its last Worker, to count its memory. */
const REST_MS = 4000
/** Long enough for a start, and for a save. */
const ANEW_MS = 5000

export class Site {
  readonly browser: Browser
  readonly tabs: Tab[] = []
  readonly rules: Rules
  /** Who has written the last record in the workspace's file. */
  private writer: Tab | undefined
  private lastState = 0
  private pauses = 0
  private isLooking = true
  private isCalm = false

  constructor(
    private readonly world: World,
    private readonly programs: Programs,
    engine: Engine,
  ) {
    this.rules = new Rules(world, this)
    this.browser = new Browser(world, engine, {
      opened: (client) => this.ownerOf(client).hearsOfFile(client, true),
      closed: (client) => this.ownerOf(client).hearsOfFile(client, false),
      refused: (client, isByChance) => this.ownerOf(client).isRefused(client, isByChance),
      deletes: (client, isInTime) => this.rules.deletes(this.ownerOf(client), isInTime),
      writes: (client, bytes, before) => this.wrote(client, bytes, before),
      refusesAnswer: (client, error) => this.ownerOf(client).isRefusedAnswer(client, error),
      readsSign: (client) => {
        if (!this.pageNamed(client)) this.ownerOf(client).readsSign(client)
      },
      asksForAll: (client) => {
        if (!isChromium(engine)) return
        const asker = this.pageNamed(client)
        if (asker) return this.rules.asksForAll(asker)
        this.rules.diskAsksForAll(this.ownerOf(client), this.hasVolume)
      },
      steals: (client, lock) => this.pageNamed(client)?.takes(lock),
    })
    this.look()
  }
  get open(): readonly Tab[] {
    return this.tabs.filter(({ isOpen }) => isOpen)
  }
  get locks(): FakeLocks {
    return this.browser.origin.locks
  }
  tabOf(id: string | undefined): Tab | undefined {
    return this.tabs.find((tab) => id !== undefined && tab.id === id)
  }
  pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.world.perform({
        kind: "pause",
        // One of its own, or a short pause would wait for a longer one before it.
        queue: `world:pause ${++this.pauses}`,
        delay: ms * TICKS_PER_MS,
        run: resolve,
      })
    })
  }
  get now(): number {
    return this.world.now / TICKS_PER_MS
  }
  private msOf(name: TimeOf): number {
    const values = TIMES_MS[name]
    return values[this.world.pick(name, values.length)]!
  }
  private look(): void {
    if (!this.isLooking) return
    this.rules.look()
    this.world.schedule("look", LOOK_MS * TICKS_PER_MS, () => this.look())
  }
  stopLooking(): void {
    this.isLooking = false
  }

  // What the pages do

  /** The site has a file of the workspace. */
  private get hasVolume(): boolean {
    return this.browser.origin.opfs.names().some((name) => name.startsWith(`${WORKSPACE}.`))
  }
  private pageNamed(client: string): Tab | undefined {
    return this.tabs.find(({ name }) => name === client)
  }
  private ownerOf(client: string): Tab {
    return this.tabs.find(({ page }) => page.workers.some(({ actor }) => actor.name === client))!
  }
  private wrote(client: string, bytes: Uint8Array, before: Uint8Array): void {
    const wordsOf = ({ buffer, byteOffset, byteLength }: Uint8Array): Int32Array =>
      new Int32Array(buffer.slice(byteOffset, byteOffset + byteLength))
    const [number = 0, builds = 0, changes = 0] = wordsOf(bytes)
    const [last = 0] = wordsOf(before)
    const tab = this.ownerOf(client)
    // A flush ahead of the first save writes the record that is there once more, and nothing is saved with it.
    if (number === last) {
      this.world.sometimes(Witness.FLUSHED_AHEAD)
      return this.rules.writes(tab, client, last, last)
    }
    this.rules.writes(tab, client, builds, last)
    tab.savedChanges = changes
    if (this.writer && this.writer !== tab) this.world.sometimes(Witness.HANDED_OVER)
    this.writer = tab
  }
  /** Runs in the page's own turn. */
  private changed(tab: Tab, state: PresenceState): void {
    const { role, wait, leaderId } = state
    const before = tab.state.role
    this.world.note({ tab: tab.name, role, wait, leaderId })
    tab.state = state
    if (role === Role.Leader || role === Role.Parked) tab.id = leaderId
    tab.lookAtLock(this.now, 0)
    if (role === Role.Parked) tab.hasParked()
    if (before === Role.Parked && role === Role.Leader) {
      this.world.sometimes(Witness.CAME_BACK)
      // Its programs go on where they were.
      this.write(tab)
    }
    if (before === Role.Parked && role === Role.Joining) {
      this.world.sometimes(Witness.SUPERSEDED)
      this.rules.loses(tab, this.writer)
    }
    if (role === Role.Ended) this.rules.ended(tab)
  }
  private setupOf(tab: Tab): PageSetup {
    return {
      parks: tab.kind.parks,
      databases: tab.page.databases,
      installMs: this.msOf("install"),
      startDisk: () => this.startDisk(tab),
      hears: {
        changed: (state) => this.changed(tab, state),
        starts: () => {
          this.rules.starts(tab)
          tab.isReady = tab.wasHidden = tab.hasCrashed = false
          tab.runtimeClears = 0
          tab.hasFile = tab.isFileOpen = tab.hasLostFiles = false
          tab.hasRuntimeClearBegun = this.browser.isClearing
          tab.words = undefined
        },
        ready: () => {
          tab.isReady = true
        },
        opens: (words) => void (tab.words = words),
        over: (what, reason) => {
          this.rules.over(tab, what, reason)
          tab.published = undefined
          if (/hid before/.test(String(reason))) this.world.sometimes(Witness.PUT_OFF)
        },
      },
    }
  }
  /** What `new Worker` gives the page. */
  private startDisk(tab: Tab): globalThis.Worker {
    const { world, browser, programs } = this
    const worker = browser.startWorker(tab.page, `${tab.kind.name}-disk`, programs.disk)
    const [near, far] = world.channels.connect(tab.page.actor, worker.actor)
    const device: DiskSetup = {
      workMs: () => this.msOf("work"),
      saving: (isSaving) => {
        tab.saves(isSaving, this.now)
        // The timer in OneRecord stands for a synchronous call. CloseAll cannot interrupt it.
        if (browser.engine === Engine.Firefox) browser.sleeps(worker, isSaving)
      },
      heard: () => void (tab.hasHeardDisk = true),
      sleeps: (isAsleep) => browser.sleeps(worker, isAsleep),
    }
    tab.hasHeardDisk = tab.isSaving = tab.hasFile = tab.isFileOpen = false
    tab.savedChanges = 0
    tab.isRefusedByChance = undefined
    tab.forgetsSign()
    void this.run(worker.actor, "serve", (program) =>
      program.serve(far as unknown as MessagePort, device),
    )
    return Object.assign(near, {
      terminate: () => {
        // Nobody hears any more what the Worker has said.
        near.onmessage = null
        near.close()
        browser.endWorker(worker)
      },
    }) as unknown as globalThis.Worker
  }

  // What is done to them

  /** In a turn of the actor. One that is gone does nothing. */
  private run<Exports>(
    actor: Actor<Exports>,
    label: string,
    task: (program: Exports) => unknown,
  ): Promise<void> {
    return this.world.call(actor, label, task).then(
      () => {},
      (error: unknown) => {
        if (!(error instanceof ActorKilledError)) throw error
      },
    )
  }
  private runPage(tab: Tab, label: string, task: (program: PageProgram) => unknown): Promise<void> {
    return this.run(tab.page.actor, label, task)
  }

  openTab(kind: TabKind, isHidden: boolean): Tab {
    // The new page can ask at once who has the volume, and what it hears then counts from now, between two looks.
    for (const tab of this.tabs) tab.lookAtLock(this.now, 0)
    const program = kind.isNewer ? this.programs.newerPage : this.programs.page
    const page = this.browser.openPage(kind.name, program, {
      isHidden,
      reportError: (error) => this.hearReport(tab, error),
    })
    const tab: Tab = new Tab(page, kind, isHidden, this.now)
    tab.hasClearBegun = this.browser.isClearing
    this.tabs.push(tab)
    const setup = this.setupOf(tab)
    void this.runPage(tab, "join", (program) => {
      tab.listened = tab.page.window.listening
      program.join(setup)
    })
    return tab
  }
  /** Its page says that something was not saved: to its error handler, or to whoever leaves. */
  private hearReport(tab: Tab, error: unknown): void {
    tab.hasReported = true
    this.rules.reports(tab, error)
  }
  hide(tab: Tab): Promise<void> {
    tab.isSeen = false
    tab.hiding = this.runPage(tab, "hide", () => {
      tab.wasHidden = true
      tab.page.window.see(true)
    })
    return tab.hiding
  }
  async show(tab: Tab): Promise<void> {
    const { page } = tab
    this.browser.goOn(page)
    if (tab.isSeen) return
    tab.isSeen = true
    tab.timesShown++
    this.rules.isSeenAgain(tab)
    await this.runPage(tab, "show", () => {
      page.window.see(false)
      if (tab.isKept) page.window.restore()
      tab.isKept = false
    })
  }
  /** The browser stops the page some time after it was hidden, unless somebody looks at it again. */
  async suspend(tab: Tab): Promise<void> {
    const { timesShown } = tab
    // A page that is busy hears of it later.
    await (tab.isSeen ? this.hide(tab) : tab.hiding)
    await this.stopLater(tab, timesShown)
  }
  /** Unless it has been seen more than `timesShown` times by then. */
  private async stopLater(tab: Tab, timesShown: number): Promise<void> {
    await this.pause(this.msOf("suspend"))
    // Only between two tasks, so that the page has heard that it is hidden.
    if (tab.isOpen && tab.page.isBusy) return this.stopLater(tab, timesShown)
    if (!tab.isSeen && tab.timesShown === timesShown) this.stop(tab)
  }
  private stop(tab: Tab): void {
    if (this.isCalm || !tab.isOpen || tab.page.isStopped || tab.isLeaving) return
    // It stops only a page that it keeps for the way back.
    if (this.browser.engine === Engine.Firefox && !tab.isKept) return
    tab.isStoppedAt(this.now)
    if (tab.stoppedSaving) this.world.sometimes(Witness.LEFT_TOO_SOON)
    this.browser.stop(tab.page)
  }
  /** Somebody goes to another site in this tab. `isKept`: the browser keeps the page for the way back. */
  private async leavePage(tab: Tab, isKept: boolean): Promise<void> {
    tab.isSeen = false
    let changes = 0
    const { window } = tab.page
    await this.runPage(tab, "leave the page", () => {
      tab.wasHidden = true
      if (tab.isReady && tab.leads && tab.isFileOpen) changes = tab.changes
      window.leave(isKept)
      window.see(true)
    })
    const stoodMs = await this.browser.letStand(tab.page)
    if (!isKept) this.rules.closes(tab, changes, stoodMs)
  }
  async keep(tab: Tab): Promise<void> {
    if (!tab.isSeen || !tab.isRunning) return
    // Firefox excludes a page with active Web Locks (including its Workers') from the back-forward cache.
    if (this.browser.engine === Engine.Firefox && tab.hasLocks) return this.close(tab)
    tab.isKept = true
    const { timesShown } = tab
    await this.leavePage(tab, true)
    await this.stopLater(tab, timesShown)
  }
  async close(tab: Tab): Promise<void> {
    if (tab.isRunning) await this.leavePage(tab, false)
    this.crash(tab)
  }
  /** Without a word to the page. */
  crash(tab: Tab): void {
    if (tab.isClosed) return
    tab.isClosed = true
    this.browser.killPage(tab.page)
  }
  /**
   * One that is ended before its page has heard of it is missed only after 20 s, see `OwnDisk.look`. That isn't played here, and neither is
   * the moment after it, until the Worker has the page's answer.
   */
  crashDisk(tab: Tab): void {
    const worker = tab.page.workers.find(({ actor, isEnding }) => !isEnding && actor.alive)
    if (!worker || !tab.hasHeardDisk) return
    tab.hasCrashed = true
    this.browser.killWorker(worker)
  }
  async stall(tab: Tab, ms: number): Promise<void> {
    if (!tab.isRunning) return
    this.browser.setBusy(tab.page, true)
    await this.pause(ms)
    if (tab.isOpen) this.browser.setBusy(tab.page, false)
  }
  clear(): void {
    if (this.browser.isClearing) return
    for (const tab of this.open) tab.clearBegins()
    this.browser.clear(() => {
      this.world.note(FILES_GONE)
      if (this.browser.engine === Engine.Firefox) this.world.sometimes(Witness.FIREFOX_CLEAR)
      for (const tab of this.open) tab.isCleared()
    })
  }
  publish(tab: Tab): void {
    void this.runPage(tab, "publish", (program) => {
      if (!tab.leads) return
      tab.published = ++this.lastState
      program.publish(tab.published)
    })
  }
  write(tab: Tab): void {
    void this.runPage(tab, "write", (program) => program.write())
  }

  /** `isWriting`: a program changes a file as its last thing. */
  async leave(tab: Tab, isWriting: boolean): Promise<void> {
    if (tab.hasLeft || !tab.isRunning) return
    tab.hasLeft = tab.isLeaving = true
    let changes = 0
    const leaving = this.runPage(tab, "leave", (program) => {
      if (isWriting) program.write()
      if (tab.leads && tab.hasVolume) changes = tab.changes
      tab.leftWithout = program.hasRuntime() && !tab.holder
      return program.leave().catch((error: unknown) => this.hearReport(tab, error))
    })
    await this.world.within(`${tab.kind.name} leaves`, LEAVE_MS, leaving)
    this.rules.saves(tab, changes)
    tab.isLeaving = false
  }
  /** Everything that was stopped goes on, and somebody changes a file in every tab. */
  calmDown(): void {
    this.isCalm = true
    for (const tab of this.open) {
      this.browser.setBusy(tab.page, false)
      this.browser.goOn(tab.page)
      this.write(tab)
    }
  }
  /** Each tab leaves, and then has nothing left. */
  async end(): Promise<void> {
    const tabs = this.open
    await Promise.all(tabs.map((tab, at) => this.leave(tab, at % 2 === 0)))
    await this.pause(REST_MS)
    for (const tab of tabs) {
      this.checkLeft(tab)
      this.rules.hasLeft(tab)
    }
  }
  /** The others have left. What one of them was excused for may not keep the next one from its volume. */
  async startsAnew(): Promise<void> {
    const tab = this.openTab({ name: "anew", parks: false, isNewer: false }, false)
    await this.pause(ANEW_MS)
    this.write(tab)
    await this.pause(ANEW_MS)
    const hasSaved = tab.leads && tab.isReady && tab.savedChanges > 0
    const cause = "a tab opened after a start that the browser refused doesn't start and save"
    this.world.always(Rule.SETTLES, hasSaved, cause, tab.describe())
    await this.leave(tab, false)
  }
  private checkLeft({ page, name, listened }: Tab): void {
    const { timers, ports } = this.world.resources(page.actor as Actor)
    // It has asked for a lock of its disk Worker, to hear when that one ends.
    const stuck = page.workers
      .filter(({ isStuck }: Worker) => isStuck)
      .map(({ actor }) => actor.name)
    const inVain = page.locks
      .waitsFor(name)
      .filter((lock) => stuck.includes(page.locks.holder(lock) ?? ""))
    const left = Object.entries({
      channels: this.browser.channelsOf(page),
      locks: page.locks.entries(name) - inVain.length,
      listeners: page.window.listening - listened,
      workers: page.workers.filter(({ actor, isStuck }: Worker) => actor.alive && !isStuck).length,
      timers,
      ports,
    }).filter(([, count]) => count > 0)
    const cause = `a page that has left still has ${left.map(([what]) => what).join(", ")}`
    this.world.always(Rule.LEAVES_CLEAN, left.length === 0, cause, name)
  }
}
