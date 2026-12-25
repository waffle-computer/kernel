/**
 * Several tabs of one site that share a workspace, in one realm. The browser is played, with its locks, its channels and the people
 * who look at the tabs, and so is each tab's runtime: its disk Worker takes the volume's lock, gives it up when the tab is hidden,
 * and takes it back if nobody has written meanwhile.
 */
import { FakeLocks } from "../../../../../../../tools/waffle-sim/origin/locks.ts"
import {
  ChannelHub,
  type ChannelPeer,
} from "../../../../../../../tools/waffle-sim/origin/channels.ts"
import {
  type RuntimeAvailability,
  RuntimeAvailabilityState,
} from "../../../../../core/control/page-owner.ts"
import { type PageView, Sight } from "../../../../../kernel/page/api/life/parking.ts"
import { Fate, type VolumeNews } from "../../../../../kernel/page/api/life/volume-news.ts"
import {
  channelName,
  type Message,
  REVISION,
  Say,
  viewName,
} from "../../../../../kernel/page/api/tabs/messages.ts"
import { Presence } from "../../../../../kernel/page/api/tabs/presence.ts"
import {
  type Channel,
  holdUntil,
  type Surroundings,
  type ViewLinks,
} from "../../../../../kernel/page/api/tabs/surroundings.ts"
import type {
  LeaderRuntime,
  PresenceStartup,
  PresenceState,
} from "../../../../../kernel/page/types/tabs.ts"
import { lifeLock } from "../../../../../store/disk/disk-watch.ts"
import {
  haveSameHolder,
  isTaken,
  type Locks,
  whenReleased,
} from "../../../../../store/disk/web-locks.ts"
import { type OwnerLoss, OwnerLossReason } from "../../../../../vfs/runtime-error.ts"
import { RuntimeStartupStage as Stage } from "../../../../../vfs/shared/startup-stage.ts"

const VOLUME = "shared"
export const LOCK = `volume:${VOLUME}`
/** Long enough for every step here that waits for nothing. */
const HANG_MS = 5000
const SILENCE_MS = 60
/**
 * A tab waits for a leader's answer however late it comes, because on a busy machine it does come late. A tab that did not would start
 * once more, which is right, but not what the test is about.
 */
const PATIENT_MS = 1e6
/** For a tab whose leader is silent. */
export const IMPATIENT = { answerMs: 30 } as const
/** So often a runtime that comes back looks whether somebody else has its volume. */
const RETURN_MS = 10

/** Until it is so. Nothing here takes long, so a test that waits for this for long is wrong. */
export async function until(isSo: () => boolean, what: string): Promise<void> {
  const end = performance.now() + HANG_MS
  while (!isSo()) {
    if (performance.now() > end) throw new Error(`never came: ${what}`)
    await Bun.sleep(1)
  }
}
/** Everything that was about to happen by itself has happened, also what waits for an answer. */
export const quiet = (): Promise<void> => Bun.sleep(IMPATIENT.answerMs + SILENCE_MS + 20)

export interface TabOptions {
  readonly isHidden?: boolean
  /** It gives its volume up when it is hidden, as on a phone. */
  readonly parks?: boolean
  readonly revision?: number
  /** For so long it waits for an answer, and in line behind somebody silent. */
  readonly answerMs?: number
  readonly silenceMs?: number
}
export class PlayedSite {
  readonly channels = new ChannelHub()
  /** Chromium gives the pages that come after a clear other ones. */
  locks = new FakeLocks()
  /** Whose changes were the last. */
  writer: PlayedRuntime | undefined
  readonly tabs: PlayedTab[] = []

  open(name: string, options: TabOptions = {}): PlayedTab {
    const tab = new PlayedTab(this, name, options)
    this.tabs.push(tab)
    return tab
  }
  clear(): void {
    this.locks = new FakeLocks()
    this.writer = undefined
  }
  async end(): Promise<void> {
    for (const tab of this.tabs) if (!tab.closed) tab.thaw()
    await Promise.all(this.tabs.map(({ closed, presence }) => closed || presence.leave()))
  }
}

class PlayedView implements PageView {
  private readonly listeners = new Set<(sight: Sight) => void>()
  constructor(private isAway: boolean) {}
  isHidden = (): boolean => this.isAway
  isStoppedWhenHidden = (): boolean => false
  listen(listener: (sight: Sight) => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  see(sight: Sight): void {
    if (sight === Sight.Hidden) this.isAway = true
    if (sight === Sight.Visible) this.isAway = false
    for (const listener of Array.from(this.listeners)) listener(sight)
  }
  get listening(): number {
    return this.listeners.size
  }
}

export class PlayedTab implements ChannelPeer {
  /** The browser has stopped it: it hears nothing, and says nothing. */
  suspended = false
  closed = false
  readonly view: PlayedView
  /** What this page got from the browser when it was opened. */
  readonly locks: FakeLocks
  readonly presence: Presence
  readonly states: PresenceState[] = []
  readonly runtimes: PlayedRuntime[] = []
  readonly signals: AbortSignal[] = []
  /** What the app does before it makes its runtime, and after that is ready. */
  before: () => Promise<void> = async () => {}
  after: () => Promise<void> = async () => {}
  /** The app's start. */
  app = (startup: PresenceStartup): Promise<LeaderRuntime> => this.startOne(startup)
  /** Something else in this page has a runtime until it is settled. */
  held: Promise<void> | undefined
  /** The browser says nothing about its locks before that. */
  slowLocks: Promise<void> | undefined
  /** How often it has asked its leader for terminals. */
  views = 0
  /** The kind of each message that has reached it. */
  readonly heard: string[] = []
  private readonly hearers = new Set<(news: VolumeNews) => void>()

  constructor(
    readonly site: PlayedSite,
    readonly name: string,
    readonly options: TabOptions,
  ) {
    this.locks = site.locks
    this.view = new PlayedView(options.isHidden ?? false)
    this.presence = new Presence({ start: (startup) => this.start(startup) }, this.around())
    this.presence.onChange = (state) => this.states.push(state)
  }
  private links(): ViewLinks {
    const locks = this.locks.manager(this.name) as Locks
    return {
      open: (viewer, hear) => this.openChannel(viewName(VOLUME, viewer), hear),
      hold: (viewer, signal) => holdUntil(locks, viewName(VOLUME, viewer), signal),
      whenGone: (viewer, signal) => whenReleased(locks, viewName(VOLUME, viewer), signal),
    }
  }
  private openChannel<Said>(name: string, hear: (data: unknown) => void): Channel<Said> {
    return this.site.channels.open(this, name, (data) => {
      this.heard.push((data as { readonly kind: string }).kind)
      hear(data)
    })
  }
  private around(): Surroundings {
    const { name, locks, view, options } = this
    const manager = locks.manager(name)
    const mine = manager as Locks
    return {
      lock: {
        isTaken: async () => {
          await this.slowLocks
          return isTaken(mine, LOCK)
        },
        isWith: async (life) => {
          await this.slowLocks
          return haveSameHolder(manager, LOCK, lifeLock(life))
        },
        whenFree: (signal) => whenReleased(mine, LOCK, signal),
      },
      links: this.links(),
      view,
      openChannel: (hear) => this.openChannel(channelName(VOLUME), hear),
      runtimeAvailability: () => this.owner(),
      hearOfVolume: (listener) => {
        this.hearers.add(listener)
        return () => this.hearers.delete(listener)
      },
      newId: () => `${name}-${++this.views}`,
      id: name,
      revision: options.revision ?? REVISION,
      answerMs: options.answerMs ?? PATIENT_MS,
      silenceMs: options.silenceMs ?? SILENCE_MS,
    }
  }
  private owner(): RuntimeAvailability {
    const gone = this.held ?? this.runtimes.find(({ isGone }) => !isGone)?.gone
    if (!gone) return { state: RuntimeAvailabilityState.Free }
    const released = async (signal?: AbortSignal): Promise<void> => {
      const { promise, reject } = Promise.withResolvers<void>()
      signal?.addEventListener("abort", () => reject(signal.reason))
      await Promise.race([gone, promise])
    }
    return { state: RuntimeAvailabilityState.Held, released, changed: released }
  }
  private start(startup: PresenceStartup): Promise<LeaderRuntime> {
    this.signals.push(startup.signal)
    return this.app(startup)
  }
  async startOne(startup: PresenceStartup): Promise<PlayedRuntime> {
    await this.before()
    const runtime = new PlayedRuntime(this)
    this.runtimes.push(runtime)
    try {
      await runtime.open(startup)
      await this.after()
    } catch (error) {
      await runtime.dispose()
      throw error
    }
    return runtime
  }

  tell(news: VolumeNews): void {
    for (const hear of Array.from(this.hearers)) hear(news)
  }
  get role(): PresenceState["role"] {
    return this.presence.state.role
  }
  get starts(): number {
    return this.signals.length
  }
  /** Each state in one word, or two with what it waits for. */
  get story(): string[] {
    return this.states.map(({ role, wait }) => (wait ? `${role} ${wait}` : role))
  }
  /** How often it has said that it is there. */
  get answers(): number {
    const said = this.site.channels.traffic.filter(({ page }) => page === this.name)
    return said.filter(({ message }) => (message as Message).kind === Say.Here).length
  }
  /** What it still has of the browser. */
  get left(): Record<string, number> {
    const { name, site, view, hearers } = this
    const all = {
      channels: site.channels.openChannels(this),
      locks: this.locks.entries(name) + this.locks.entries(`${name}/disk`),
      listeners: view.listening + hearers.size,
    }
    return Object.fromEntries(Object.entries(all).filter(([, count]) => count > 0))
  }

  leads = (): Promise<void> => until(() => this.role === "leader", `${this.name} leads`)
  follows = (other: PlayedTab): Promise<void> =>
    until(
      () => this.role === "follower" && this.presence.state.leaderId === other.name,
      `${this.name} follows ${other.name}`,
    )
  waits = (wait: string): Promise<void> =>
    until(() => this.presence.state.wait === wait, `${this.name} waits: ${wait}`)
  ends = (): Promise<void> => until(() => this.role === "ended", `${this.name} has ended`)

  /** Also as when the browser kills it. */
  close(): void {
    this.closed = true
    this.site.channels.drop(this)
    this.locks.exit(this.name)
    this.endDisk()
  }
  /** The browser ends its disk Worker. The page hears of that only when it has time. */
  endDisk(): void {
    this.locks.exit(`${this.name}/disk`)
  }
  hide(): void {
    this.view.see(Sight.Hidden)
    for (const runtime of this.runtimes) runtime.hide()
  }
  show(): void {
    this.view.see(Sight.Visible)
    for (const runtime of this.runtimes) void runtime.show()
  }
  /** Its browser stops it. What the others say is told to it when it goes on. */
  freeze(): void {
    this.hide()
    this.site.channels.hold(this)
  }
  thaw(): void {
    this.site.channels.release(this)
    this.show()
  }
}

export class PlayedRuntime implements LeaderRuntime {
  isGone = false
  /** A disposal that doesn't end before this does. */
  slowEnd: Promise<void> | undefined
  /** Its Workers got these from the browser when they started. */
  readonly locks: FakeLocks
  readonly gone: Promise<void>
  private readonly life: string
  private readonly whenGone = Promise.withResolvers<void>()
  private readonly givenUp = Promise.withResolvers<never>()
  private isOpen = false
  private isEnding = false
  private giveBack: (() => void) | undefined

  constructor(private readonly tab: PlayedTab) {
    this.locks = tab.site.locks
    this.gone = this.whenGone.promise
    this.givenUp.promise.catch(() => {})
    this.life = `${tab.name}-${tab.runtimes.length}`
    void this.asDisk(() => this.locks.request(lifeLock(this.life), {}, () => this.gone))
    tab.tell({ fate: Fate.Starting, life: this.life })
    if (tab.view.isHidden()) this.hide()
  }
  get hasVolume(): boolean {
    return this.giveBack !== undefined
  }
  private asDisk<T>(run: () => T): T {
    return this.locks.as(`${this.tab.name}/disk`, run)
  }
  async open({ signal, onStartupStage }: PresenceStartup): Promise<void> {
    signal.addEventListener("abort", () => this.givenUp.reject(signal.reason))
    if (signal.aborted) throw signal.reason
    if (this.locks.held(LOCK)) onStartupStage(Stage.LockWaiting)
    await Promise.race([this.take(signal), this.givenUp.promise])
    onStartupStage(Stage.LockAcquired)
    this.tab.site.writer = this
    this.isOpen = true
    onStartupStage(Stage.Ready)
  }
  private take(signal?: AbortSignal): Promise<void> {
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const keep = (): Promise<void> => {
      if (this.isEnding) return Promise.resolve()
      return new Promise((end) => {
        this.giveBack = end
        resolve()
      })
    }
    this.asDisk(() => this.locks.request(LOCK, { signal }, keep)).catch(reject)
    return promise
  }
  private get hasSuccessor(): boolean {
    const all = this.tab.site.tabs.flatMap(({ runtimes }) => runtimes)
    return all.some((other) => other !== this && other.hasVolume)
  }
  private letGo(): void {
    this.giveBack?.()
    this.giveBack = undefined
  }

  hide(): void {
    if (!this.tab.options.parks || this.isEnding) return
    if (!this.isOpen) {
      this.tab.tell({ fate: Fate.GivenUp })
      return this.givenUp.reject(new Error("hidden"))
    }
    this.letGo()
    this.tab.tell({ fate: Fate.Away })
  }
  /** Whoever has the volume may keep it for as long as somebody looks at that tab. */
  async show(): Promise<void> {
    if (!this.isOpen || this.hasVolume || this.isEnding) return
    const late = new AbortController()
    const timer = setInterval(() => void (this.hasSuccessor && late.abort()), RETURN_MS)
    const isBack = await this.take(late.signal).then(
      () => this.tab.site.writer === this,
      () => false,
    )
    clearInterval(timer)
    if (isBack) this.tab.tell({ fate: Fate.Back })
    else this.lose(OwnerLossReason.Superseded)
  }
  lose(reason: OwnerLoss["reason"]): void {
    this.letGo()
    this.isOpen = false
    this.tab.tell({ fate: Fate.Lost, loss: { reason, message: `lost: ${reason}` } })
  }
  async dispose(): Promise<void> {
    if (!this.isEnding) {
      this.isEnding = true
      this.tab.tell({ fate: Fate.Ended })
    }
    await this.slowEnd
    this.letGo()
    this.isGone = true
    this.whenGone.resolve()
  }
}
