import { StorageChange } from "../../../vfs/ownership/page-lifecycle.ts"
import {
  presenceChannelName,
  type PresenceMessage,
} from "../../../vfs/ownership/presence-protocol.ts"
import { PresenceRole, type PresenceState } from "../../../vfs/ownership/presence.ts"
import {
  ActorKilledError,
  Browser,
  type BrowserOptions,
  Engine,
  TICKS_PER_MS,
  type Actor,
  type Program,
  type World,
} from "../simulator.ts"
import type * as kernelProgram from "./light-kernel-program.ts"
import { KernelStep, WORKSPACE, type KernelThread } from "./light-protocol.ts"
import type { PageSetup, PageWatch } from "./page-program.ts"
import { PresenceRules } from "./presence-rules.ts"
import { Tab, Told, type PageProgram, type TabKind } from "./tab.ts"
import { WorkspaceFiles, type ReachedFiles } from "./workspace-files.ts"

export interface TabPrograms {
  readonly page: Program<PageProgram>
  readonly kernel: Program<typeof kernelProgram>
}

export interface SiteOptions {
  readonly engine: Engine
  /** A page led the workspace before. */
  readonly led: boolean
  /** What else the browser does, or tells the suite. */
  readonly browser?: Omit<BrowserOptions, "engine" | "stopDelay">
}

/** How many milliseconds each of a kernel's steps may take. */
const PACES: Readonly<Record<KernelStep, readonly number[]>> = {
  [KernelStep.BOOT]: [0, 40, 700],
  [KernelStep.MOUNT]: [0, 5, 400],
  [KernelStep.COMMIT]: [0, 5, 400],
  [KernelStep.DETACH]: [0, 5, 60],
  [KernelStep.REPORT]: [0, 5, 60],
  [KernelStep.REOPEN]: [0, 5, 60],
}
/** How long a stopped Worker goes on, and how long the browser takes to free its files after. */
const STOP_MS = [0, 5, 300]
const UNLOCK_MS = [0, 5, 90]
/** How long after a page was hidden the browser suspends it. */
const SUSPEND_MS = [0, 2, 1500]
/** How long the user takes to go from one tab to another. */
const SHOW_MS = [0, 20, 1000]
/** A page that answers nothing for this long may be taken for gone after a clear. */
const UNHEARD_MS = 500
/** The key under which a page remembers that it led. */
export const LED_MARK = `waffle-presence-led:${WORKSPACE}`

const CHANGE_TOLD: Readonly<Record<StorageChange, Told | undefined>> = {
  [StorageChange.Parked]: Told.PARKED,
  [StorageChange.Resumed]: Told.OWNS,
  [StorageChange.Ended]: Told.LOST,
  [StorageChange.Abandoned]: undefined,
}

/** One site in one browser, its tabs, and what the user and the browser do to them. */
export class TabsSite {
  readonly browser: Browser
  readonly tabs: Tab[] = []
  readonly rules: PresenceRules
  private readonly files: WorkspaceFiles
  /** The lock manager each page got when it opened. A Worker gets the one the site has by then. */
  private readonly pageLocks = new Map<Tab, Browser["origin"]["locks"]>()
  /** From now on the browser suspends nothing by itself. */
  private isCalm = false
  /** What each kernel Worker's end frees, and whom it tells. */
  private readonly exits = new Map<string, () => void>()

  constructor(
    protected readonly world: World,
    private readonly programs: TabPrograms,
    protected readonly options: SiteOptions,
  ) {
    this.browser = new Browser(world, {
      ...options.browser,
      engine: options.engine,
      stopDelay: (client) => this.kernelStops(client),
    })
    this.rules = new PresenceRules(world, this.browser)
    this.files = new WorkspaceFiles(this.browser, () => this.rules.checkFiles(this.tabs))
    if (options.led) this.browser.origin.localStorage.setItem(LED_MARK, "")
  }

  get live(): readonly Tab[] {
    return this.tabs.filter((tab) => tab.alive)
  }

  /** The tab whose page took part in presence as `id`. */
  tabOf(id: string | undefined): Tab | undefined {
    return this.tabs.find((tab) => id !== undefined && tab.was(id))
  }

  pause(ms: number): Promise<void> {
    return new Promise((resolve) => {
      this.world.schedule("pause", ms * TICKS_PER_MS, resolve)
    })
  }

  open(kind: TabKind, visible: boolean): Tab {
    const page = this.browser.openPage(kind.name, this.programs.page)
    const tab = new Tab(page, kind)
    this.pageLocks.set(tab, this.browser.origin.locks)
    this.tabs.push(tab)
    if (visible) this.join(tab)
    else void this.openHidden(tab)
    return tab
  }

  private async openHidden(tab: Tab): Promise<void> {
    tab.hide()
    await new Promise<void>((resolve) => {
      this.browser.tellPage(tab.page as Actor, (page) => {
        page.setVisibility("hidden")
        resolve()
      })
    })
    this.join(tab)
  }

  /** Run `task` in the tab's page. Undefined if the page is gone first. */
  async ask<T>(
    tab: Tab,
    label: string,
    task: (program: PageProgram) => T,
  ): Promise<Awaited<T> | undefined> {
    try {
      return await this.world.call(tab.page, label, task)
    } catch (error) {
      if (error instanceof ActorKilledError) return undefined
      throw error
    }
  }

  join(tab: Tab): void {
    const setup = this.setup(tab)
    void this.ask(tab, "join", (program) => program.join(setup))
  }

  protected setup(tab: Tab): PageSetup {
    return {
      name: tab.page.name,
      revision: tab.kind.revision,
      park: tab.kind.park,
      startKernel: () => this.startKernel(tab),
      watch: this.watch(tab),
    }
  }

  leave(tab: Tab): Promise<unknown> {
    return this.ask(tab, "leave", (program) => {
      tab.leaves()
      return program.leave()
    })
  }

  hide(tab: Tab): void {
    tab.hide()
    this.browser.tellPage(tab.page as Actor, (page) => page.setVisibility("hidden"))
  }

  /** The user comes back to the tab, however it was put away. */
  show(tab: Tab): void {
    if (tab.frozen) this.browser.thaw(tab.page as Actor)
    if (tab.stashed) this.browser.tellPage(tab.page as Actor, (page) => page.restore())
    tab.show()
    this.browser.tellPage(tab.page as Actor, (page) => page.setVisibility("visible"))
  }

  showSoon(tab: Tab): void {
    this.world.schedule("show", this.one("show", SHOW_MS) * TICKS_PER_MS, () => {
      if (tab.alive) this.show(tab)
    })
  }

  /** The browser suspends a hidden tab, sooner or later. */
  suspend(tab: Tab): void {
    if (tab.visible) this.hide(tab)
    this.freezeSoon(tab)
  }

  /** The user leaves the page, which goes into the back/forward cache. */
  stash(tab: Tab): void {
    tab.stash()
    const page = tab.page as Actor
    this.browser.tellPage(page, (origin) => origin.setVisibility("hidden"))
    this.browser.tellPage(page, (origin) => origin.stash())
    this.freezeSoon(tab)
  }

  private freezeSoon(tab: Tab): void {
    this.world.schedule("suspend", this.one("suspend", SUSPEND_MS) * TICKS_PER_MS, () => {
      if (this.isCalm || !tab.alive || tab.visible || tab.frozen) return
      this.endStall(tab)
      tab.suspend()
      this.rules.unheard(tab)
      this.browser.freeze(tab.page as Actor)
      this.froze(tab)
    })
  }

  /** Nothing goes wrong any more: what is suspended comes back, and what is busy gets done. */
  calmDown(): void {
    this.isCalm = true
    for (const tab of this.live) {
      tab.refuse(0)
      this.endStall(tab)
      if (tab.frozen || tab.stashed) this.show(tab)
    }
  }

  /** The page is busy with one long task. Its Workers go on. */
  stall(tab: Tab, ms: number): void {
    if (tab.frozen || tab.stalled) return
    tab.stall()
    if (ms >= UNHEARD_MS) this.rules.unheard(tab)
    this.world.freeze(tab.page as Actor)
    this.world.schedule("stall-ends", ms * TICKS_PER_MS, () => this.endStall(tab))
  }

  private endStall(tab: Tab): void {
    if (!tab.stalled) return
    tab.endStall()
    if (tab.alive) this.world.thaw(tab.page as Actor)
  }

  /**
   * WebKit turns down some of the page's next requests for the leader lock. The other engines never
   * do, and in Chromium a leader without its lock cannot warn pages opened after a clear.
   */
  refuseLeaderLock(tab: Tab, times: number): void {
    if (this.options.engine === Engine.WEBKIT) tab.refuse(times)
  }

  focus(tab: Tab): void {
    this.browser.tellPage(tab.page as Actor, (page) => page.focus())
  }

  close(tab: Tab): void {
    this.browser.kill(tab.page as Actor)
  }

  crashKernel(tab: Tab): void {
    const { kernel } = tab
    if (!kernel?.actor.alive) return
    tab.crashKernel()
    this.browser.kill(kernel.actor)
    this.kernelGone(kernel.actor.name, 0)
  }

  clearSiteData(): void {
    this.browser.clearSiteData()
    // Firefox and WebKit can clear a site's files and leave its `localStorage`.
    const isMarkCleared =
      this.options.engine === Engine.CHROMIUM || this.world.pick("clear mark", 2) === 0
    if (isMarkCleared) this.browser.origin.localStorage.clear()
    for (const tab of this.live) {
      tab.outdate()
      if (tab.frozen || tab.stalled) this.rules.unheard(tab)
    }
  }

  private startKernel(tab: Tab): KernelThread {
    const page = tab.page as Actor
    let files: ReachedFiles
    const worker = this.browser.startWorker(
      page,
      `${page.id}-kernel`,
      this.programs.kernel,
      (program, scope) => program.serve(scope as unknown as MessagePort, files),
    )
    const actor = this.browser.workersOf(page).at(-1)!
    files = this.files.reach(actor.name, (step) => this.one(`kernel ${step}`, PACES[step]))
    tab.startedKernel({ actor, files })
    return {
      worker: worker as unknown as Worker,
      seen: this.browser.origin.locks === this.pageLocks.get(tab),
      onExit: (gone) => {
        this.exits.set(actor.name, () => {
          files.close()
          if (!page.alive) return
          page.post({
            kind: "worker-gone",
            queue: `locks:${page.name}`,
            delay: this.world.transit(),
            run: gone,
          })
        })
      },
    }
  }

  private kernelStops(kernel: string): number {
    const delay = this.one("stop", STOP_MS) * TICKS_PER_MS
    this.kernelGone(kernel, delay)
    return delay
  }

  /** The browser frees the files of a Worker some time after it is gone, and the page hears of it. */
  private kernelGone(kernel: string, after: number): void {
    const exit = this.exits.get(kernel)
    if (!exit) return
    this.exits.delete(kernel)
    this.world.perform({
      kind: "kernel-gone",
      queue: `kernel-gone:${kernel}`,
      // Later than the end of the Worker itself, which is due at `after`.
      delay: after + 1 + this.one("unlock", UNLOCK_MS) * TICKS_PER_MS,
      run: exit,
    })
  }

  private watch(tab: Tab): PageWatch {
    return {
      joined: (id) => tab.joined(id),
      changed: (state) => this.changed(tab, state),
      starts: (isShown) => {
        tab.launches()
        this.rules.starts(tab, isShown)
      },
      owns: () => tab.tell(Told.OWNS),
      leaderLock: (held) => tab.tellLeaderLock(held),
      storage: (change) => {
        tab.tell(CHANGE_TOLD[change] ?? tab.told)
        this.storageChanged(tab, change)
      },
      posted: (channel, message) => {
        if (channel !== presenceChannelName(WORKSPACE)) return this.viewSends(tab, channel, message)
        this.world.note({ says: message })
        this.rules.posted(tab, message as PresenceMessage)
      },
      heard: (channel, message) => {
        if (channel !== presenceChannelName(WORKSPACE)) return this.viewHears(tab, channel, message)
        tab.news.hears(message as PresenceMessage)
      },
      handled: (channel, message) => {
        if (channel === presenceChannelName(WORKSPACE))
          this.rules.handled(tab, message as PresenceMessage)
      },
      closed: (channel) => this.viewCloses(tab, channel),
      remembered: () => this.rules.remembered(tab),
      refusesLeaderLock: () => tab.isRefused(),
    }
  }

  /** The browser suspended the page of `tab`, and its Workers. */
  protected froze(_tab: Tab): void {}

  /** Whether the presence of `tab` may end with `error` here. */
  protected endsWith(_tab: Tab, _error: Error | undefined): boolean {
    return false
  }

  /** Whether the page of `tab` may leave Workers behind when it left. */
  mayKeepWorkers(_tab: Tab): boolean {
    return false
  }

  /** The runtime of `tab` parked, resumed or ended its storage. */
  protected storageChanged(_tab: Tab, _change: StorageChange): void {}

  /** `tab` sends `message` to the page at the other end of a view. */
  protected viewSends(_tab: Tab, _channel: string, _message: unknown): void {}

  /** `tab` hears `message`, from any page. */
  protected viewHears(_tab: Tab, _channel: string, _message: unknown): void {}

  protected viewCloses(_tab: Tab, _channel: string): void {}

  private changed(tab: Tab, state: PresenceState): void {
    tab.changed(state)
    this.world.note({ tab: tab.page.name, role: state.role, wait: state.wait })
    if (state.role !== PresenceRole.Ended) return
    this.rules.ended(tab, state, this.tabs, this.endsWith(tab, state.error))
  }

  protected one(stream: string, values: readonly number[]): number {
    return values[this.world.pick(stream, values.length)]!
  }
}
