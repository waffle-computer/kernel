import type { StorageParkPolicy } from "../../../vfs/ownership/page-lifecycle.ts"
import { PresenceRole, type PresenceState } from "../../../vfs/ownership/presence.ts"
import type { Actor } from "../simulator.ts"
import { LeaderNews } from "./leader-news.ts"
import type * as pageProgram from "./page-program.ts"
import type { ReachedFiles } from "./workspace-files.ts"

/** What every page program here can do. */
export type PageProgram = Pick<typeof pageProgram, "join" | "leave" | "seen">

/** What a page was told about the storage of its runtime. */
export const Told = {
  /** Its present runtime has not said yet that it has the workspace. */
  NOTHING: "nothing",
  OWNS: "owns",
  PARKED: "parked",
  LOST: "lost",
} as const
export type Told = (typeof Told)[keyof typeof Told]

export interface TabKind {
  readonly name: string
  readonly park: StorageParkPolicy
  readonly revision: number
}

export interface TabKernel {
  readonly actor: Actor
  /** Its files, if they are stand-ins too. */
  readonly files?: ReachedFiles
}

/** One tab as the simulation knows it, beside what its page believes. */
export class Tab {
  /** Every id the page took part in presence as, the present one last. */
  private readonly ids: string[] = []
  private presence: PresenceState = { role: PresenceRole.Joining }
  private storage: Told = Told.NOTHING
  private leaderLock = false
  private shown = true
  private suspended = false
  private busy = false
  private cached = false
  private leaving = false
  private old = false
  /** So many of its next requests for the leader lock are turned down. */
  private refusals = 0
  private refusedInARow = 0
  private runtime: TabKernel | undefined
  private crashed = false
  private hasLaunched = false
  readonly news: LeaderNews
  /** Its present start is under way. */
  private isStarting = false
  private straddles = false
  /** The leader whose view the user closed. */
  private unviewed: string | undefined

  constructor(
    readonly page: Actor<PageProgram>,
    readonly kind: TabKind,
  ) {
    this.news = new LeaderNews(kind.revision)
  }

  get state(): PresenceState {
    return this.presence
  }

  get id(): string | undefined {
    return this.ids.at(-1)
  }

  get alive(): boolean {
    return this.page.alive
  }

  get leads(): boolean {
    return this.presence.role === PresenceRole.Leader
  }

  get isParked(): boolean {
    return this.presence.role === PresenceRole.Parked
  }

  get isEnded(): boolean {
    return this.presence.role === PresenceRole.Ended
  }

  /** What the page was told about its runtime's storage. */
  get told(): Told {
    return this.storage
  }

  /** The page has the leader lock, as far as it knows. */
  get hasLeaderLock(): boolean {
    return this.leaderLock
  }

  /** The user looks at it. The page may not have heard yet. */
  get visible(): boolean {
    return this.shown
  }

  get frozen(): boolean {
    return this.suspended
  }

  get stalled(): boolean {
    return this.busy
  }

  /** It is in the back/forward cache. */
  get stashed(): boolean {
    return this.cached
  }

  /** It was open when the site's data was cleared. */
  get outdated(): boolean {
    return this.old
  }

  /** The page itself left the workspace. */
  get left(): boolean {
    return this.leaving
  }

  /** How many of its requests for the leader lock were turned down since it last had it. */
  get refused(): number {
    return this.refusedInARow
  }

  get kernel(): TabKernel | undefined {
    return this.runtime
  }

  get kernelCrashed(): boolean {
    return this.crashed
  }

  /** The page ever started a runtime. */
  get launched(): boolean {
    return this.hasLaunched
  }

  launches(): void {
    this.hasLaunched = true
    this.isStarting = true
    this.straddles = false
    this.storage = Told.NOTHING
  }

  /** The page said that its runtime is ready. */
  ready(): void {
    this.isStarting = false
  }

  /** The site's data was cleared while the present runtime started. */
  get startedAcrossClear(): boolean {
    return this.straddles
  }

  joined(id: string): void {
    this.ids.push(id)
    this.leaving = false
    this.news.rejoins()
  }

  /** Whether the page took part in presence as `id`, now or before. */
  was(id: string): boolean {
    return this.ids.includes(id)
  }

  changed(state: PresenceState): void {
    this.presence = state
  }

  tell(news: Told): void {
    this.storage = news
  }

  tellLeaderLock(held: boolean): void {
    this.leaderLock = held
    if (held) this.refusedInARow = 0
  }

  /** The user closed what the page shows of the leader that it follows now. */
  stopsViewing(): void {
    this.unviewed = this.presence.leaderId
  }

  /** The page should see what its leader shares. */
  get views(): boolean {
    return this.unviewed === undefined || this.unviewed !== this.presence.leaderId
  }

  leaves(): void {
    this.leaving = true
  }

  hide(): void {
    this.shown = false
  }

  stash(): void {
    this.shown = false
    this.cached = true
  }

  show(): void {
    this.shown = true
    this.cached = false
    this.suspended = false
  }

  suspend(): void {
    this.suspended = true
  }

  stall(): void {
    this.busy = true
  }

  endStall(): void {
    this.busy = false
  }

  outdate(): void {
    this.old = true
    this.straddles ||= this.isStarting
  }

  refuse(times: number): void {
    this.refusals = times
  }

  /** Whether the browser turns down the request for the leader lock that the page makes now. */
  isRefused(): boolean {
    if (this.refusals === 0) return false
    this.refusals -= 1
    this.refusedInARow += 1
    return true
  }

  startedKernel(kernel: TabKernel): void {
    this.runtime = kernel
  }

  crashKernel(): void {
    this.crashed = true
  }

  describe(): string {
    const { role, wait, leaderId, error } = this.state
    const facts = [
      role,
      wait && `waits for ${wait}`,
      leaderId && `leader ${leaderId}`,
      error && `error ${error.message}`,
      `told ${this.told}`,
      this.hasLeaderLock && "has the leader lock",
      !this.visible && "hidden",
      this.frozen && "frozen",
      this.stalled && "stalled",
      this.outdated && "from before a clear",
      this.kernel && `kernel ${this.kernel.actor.alive ? "runs" : "gone"}`,
      this.kernel?.files?.isOpen && "has the files open",
    ]
    return `${this.page.name} (${facts.filter(Boolean).join(", ")})`
  }
}
