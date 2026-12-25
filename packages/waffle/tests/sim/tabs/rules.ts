/**
 * The rules, and how they are checked. Who has the volume comes from the browser's lock, and what a page has to know from what the
 * suite did. What a page says is only ever compared with that.
 */
import { PresenceRole as Role, PresenceWait as Wait } from "../../../kernel/page/types/tabs.ts"
import type { FakeLocks, World } from "../engine.ts"
import { Known } from "./known.ts"
import { TabsExcuse as Excuse, TabsRule as Rule, TabsWitness as Witness } from "./names.ts"
import { HANDOFF_MS, Over } from "./protocol.ts"
import { holderIn, type Tab } from "./tab.ts"

/** So often all tabs are looked at. */
export const LOOK_MS = 20
/** What one tab does reaches another one within this. It takes several messages, and each of them its time. */
const LAG_MS = 300
/** An end waits so long for a last save that never comes. */
const SAVE_MS = 10_000
/** A page that is closed waits so long for its last save. */
const LEAVE_MS = 250
/** So long a page may need until it hears of clears, once its files are open. */
const HEARING_MS = 1300
/** A page waits so long for the locks of a Worker that it has ended itself. */
const ENDING_MS = 2000
/** So long a file that the browser refuses is asked for again. See `Known.CLEARED_WHILE_OPENING`. */
const OPENING_MS = 8000
/** A page that comes back waits so long for whoever has the volume, and once more if nobody has it at that moment. */
const RETURN_MS = 1000
/** After so long without a word, a tab that waits calls its leader silent. */
const SILENCE_MS = 5000
/** The page hears of a clear at once. One that has not hears of it from its disk Worker, once that has saved the next change. */
const CLEARED_MS = 3000
/**
 * The longest way to a leader: a Worker that was ended goes on for two seconds and its file is free a moment later, the next runtime
 * loses the volume again after one second, and has an end of two seconds of its own.
 */
const SETTLE_MS = 8000

/** Of the site, as far as the rules need it. */
export interface Tabs {
  readonly tabs: readonly Tab[]
  readonly browser: { readonly isBroken: boolean }
  /** What the browser gives now to one that asks for the first time. */
  readonly locks: FakeLocks
  /** A tab was opening the volume when the site's data went. */
  readonly wasClearedOpening: boolean
  /** In ms. */
  readonly now: number
  /** The tab whose page has led under this id. */
  tabOf(id: string | undefined): Tab | undefined
}

const STILL_HELD = /still held by another handle/
const RESTART = /Restart the browser/
const BROWSERS_ERROR = /^(volume shared: )?(NotFound|Unknown|NoModificationAllowed)Error: /

/** `hasRival`: another tab has the volume, or had it just now. */
interface Facts {
  readonly hasRival: boolean
  /** A start that was under way when the site's data went has broken Chromium's files for every tab. */
  readonly isBroken: boolean
  /** See `Known.OLD_TAB_HAS_NEW_FILE`. */
  readonly hasOldRival: boolean
}
type IsTrue = (tab: Tab, facts: Facts) => boolean
type Reasons = readonly (readonly [says: RegExp, isTrue: IsTrue])[]
/** Whoever reads this knows what to do. */
const CLEARED = /cleared.*([Rr]eload|loaded again)/
const CRASHED = /has failed|has ended/
const RIVAL = /Another page leads/
const waitFor = ({ isReady }: Tab): Wait | undefined => (isReady ? undefined : Wait.Leader)
/** Its runtime is from before a clear of the site's data. */
const isOld = ({ runtimeClears }: Tab): boolean => runtimeClears > 0
const isHarmed = (tab: Tab): boolean => tab.clears > 0 || tab.hasCrashed
const LEFT = [/left the workspace/, (tab: Tab) => tab.hasLeft || isHarmed(tab)] as const
const ENDED = [
  /no longer holds/,
  (tab: Tab, { isBroken, hasOldRival }: Facts) =>
    isHarmed(tab) || tab.wasHidden || isBroken || hasOldRival,
] as const
const REASONS: Readonly<Record<Over, Reasons>> = {
  [Over.Lease]: [LEFT, [/parked its storage/, (tab) => tab.page.window.isAway], ENDED],
  [Over.Start]: [
    LEFT,
    [/hid before/, (tab) => tab.page.window.isAway],
    [RIVAL, (_tab, { hasRival }) => hasRival],
    ENDED,
  ],
}

/** How long a page may say that it leads without the volume. */
function limitOf(tab: Tab, waitsForDead: boolean): number {
  if (!waitsForDead) return LAG_MS
  return LAG_MS + (tab.hasCrashed ? SAVE_MS : ENDING_MS)
}

export class Rules {
  private readonly reached = new Set<Witness | Excuse | Known>()
  /** For how long, in ms of its own time, something has been wrong with a tab. */
  private readonly wrong = new Map<string, number>()

  constructor(
    private readonly world: World,
    private readonly site: Tabs,
  ) {}

  // At one moment

  /** Each record names the one that it builds on. */
  writes(tab: Tab, client: string, builds: number, last: number): void {
    const worker = tab.page.workers.find(({ actor }) => actor.name === client)
    const hasLock = worker !== undefined && holderIn(worker.locks) === client
    this.check(Rule.ONE_WRITER, hasLock, "a tab writes without the lock of the volume", tab)
    // Else see `Known.OLD_TAB_HAS_NEW_FILE`.
    const isPresent = tab.clearedOpening || worker?.locks === this.site.locks
    this.check(Rule.ONE_WRITER, isPresent, "a tab writes with a lock from before a clear", tab)
    this.check(Rule.ONE_WRITER, builds === last, "a tab writes over what it has not read", tab)
  }
  starts(tab: Tab): void {
    this.check(
      Rule.STARTS_SEEN,
      !tab.page.window.isHidden,
      "a page that nobody looks at starts its runtime",
      tab,
    )
  }
  over(tab: Tab, what: Over, reason: unknown): void {
    const { message = "" } = (reason ?? {}) as Partial<Error>
    const facts = {
      hasRival: this.hasRival(tab),
      isBroken: this.isBroken,
      hasOldRival: this.hadOldRival(tab),
    }
    const isToldBy = (known: Facts): boolean =>
      REASONS[what].some(([says, isTrue]) => says.test(message) && isTrue(tab, known))
    const isTold = isToldBy({ ...facts, isBroken: false })
    if (!isTold && isToldBy(facts)) return this.reach(Excuse.BROKEN_FILES)
    this.check(Rule.TELLS_WHY, isTold, `a ${what} ends with "${message}"`, tab)
  }
  ended(tab: Tab): void {
    const { error } = tab.state
    if (!error) return this.check(Rule.TELLS_WHY, tab.hasLeft, "a presence ends by itself", tab)
    if (tab.clearedOpening && BROWSERS_ERROR.test(error.message))
      return this.reach(Known.CLEARED_WHILE_OPENING)
    if (this.isBroken && RESTART.test(error.message)) return this.reach(Excuse.BROKEN_FILES)
    if (tab.clearedOpening && RESTART.test(error.message))
      return this.reach(Known.CLEARED_WHILE_OPENING)
    if (this.hadOldRival(tab) && STILL_HELD.test(error.message))
      return this.reach(Known.OLD_TAB_HAS_NEW_FILE)
    if (tab.clearedOpening && this.hasRival(tab) && STILL_HELD.test(error.message))
      return this.reach(Known.CLEARED_WHILE_OPENING)
    const isTold =
      (tab.clears > 0 && CLEARED.test(error.message)) ||
      (tab.hasCrashed && CRASHED.test(error.message))
    this.check(Rule.TELLS_WHY, isTold, `a presence ends with "${error.message}"`, tab)
  }
  /**
   * A tab that has come back loses its runtime, and begins anew. `writer`: who has written last. If that was the tab itself, it has
   * to have waited in line for its whole time, and somebody had the lock meanwhile.
   */
  loses(tab: Tab, writer: Tab | undefined): void {
    const hasWaited = tab.lineMs >= RETURN_MS - 3 * LOOK_MS
    const since = tab.lineAt - tab.lineMs - 2 * LOOK_MS
    const others = hasWaited ? this.site.tabs.filter((other) => other !== tab) : []
    const hasOwner = others.some((other) => other.hadLockIn(tab.page.locks, since))
    const hasReason = writer !== tab || hasOwner || isOld(tab) || tab.hasCrashed
    if (!hasReason && others.some(({ heldUpAt }) => heldUpAt >= since))
      return this.reach(Known.LOSES_TO_THE_LINE)
    this.check(Rule.KEEPS_RUNTIME, hasReason, "a tab loses its runtime to nobody", tab)
  }
  /** Nobody else would hear that something was not saved. */
  reports(tab: Tab, error: unknown): void {
    const isTrue = tab.runtimeClears > 0 || tab.hasCrashed || tab.changes > tab.savedChanges
    this.check(Rule.SAVES_ALL, isTrue, `a page reports: ${String(error)}`, tab)
  }
  /** A tab has left. It had made `changes` before, and had the volume then. */
  saves(tab: Tab, changes: number): void {
    const isExcused = tab.runtimeClears > 0 || tab.hasCrashed || tab.isClosed
    const isSaved = isExcused || tab.savedChanges >= changes
    this.check(Rule.SAVES_ALL, isSaved, "a tab has left, and not all of its changes are saved", tab)
  }
  /** A page that led is closed. It had made `changes` before, and has stood still for `stoodMs`. */
  closes(tab: Tab, changes: number, stoodMs: number): void {
    const isExcused = isHarmed(tab) || stoodMs >= LEAVE_MS
    const isSaved = isExcused || tab.savedChanges >= changes
    this.check(Rule.SAVES_ALL, isSaved, "a page is closed before its last save", tab)
  }
  /** Whether a page has been open for so long that a clear can't escape it, whatever it does itself. */
  hasToHear(tab: Tab): boolean {
    return tab.words !== undefined && this.site.now - tab.openedAt > HEARING_MS
  }
  hasLeft(tab: Tab): void {
    const isExcused = !tab.leftWithout || tab.hasCrashed || tab.clears > 0
    const isTold = isExcused || tab.hasReported || tab.savedChanges >= tab.changes
    this.check(Rule.SAVES_ALL, isTold, "a tab has lost changes and does not say so", tab)
  }
  private get isBroken(): boolean {
    const { browser, wasClearedOpening } = this.site
    return browser.isBroken && wasClearedOpening
  }
  private check(rule: Rule, holds: boolean, cause: string, tab?: Tab): void {
    this.world.always(rule, holds, cause, holds ? "" : this.describe(tab))
  }
  describe(first?: Tab): string {
    const others = this.site.tabs.filter((tab) => tab !== first && (tab.isOpen || tab.holder))
    return (first ? [first] : [])
      .concat(others)
      .map((tab) => tab.describe())
      .join("; ")
  }

  // Over time

  /** Hidden for a moment, it has begun to wait anew. */
  isSeenAgain(tab: Tab): void {
    this.count(Rule.SAYS_SILENT, tab, false)
  }
  look(): void {
    const open = this.site.tabs.filter(({ isOpen }) => isOpen)
    // The Worker of a tab that is closed can have the lock for a while.
    for (const tab of this.site.tabs) tab.lookAtLock(this.site.now, LOOK_MS)
    for (const tab of open) {
      if (this.hasOldRival(tab)) tab.oldRivalAt = this.site.now
      this.lookAt(tab)
    }
    const holders = open.filter(({ holder }) => holder)
    if (holders.some(isOld) && !holders.every(isOld)) this.reach(Witness.OLD_AND_NEW)
  }
  private lookAt(tab: Tab): void {
    if (tab.page.isStopped) this.lookAtStopped(tab)
    if (tab.hasLeft || tab.hasEnded || !tab.isRunning) return
    this.lookAtLeader(tab)
    this.lookAtWaiting(tab)
    if (tab.state.role === Role.Follower) this.lookAtFollower(tab)
  }
  private lookAtStopped(tab: Tab): void {
    const givesUp = tab.kind.parks || tab.isKept
    const isWrong = givesUp && tab.hasVolume && !tab.stoppedSaving
    this.check(Rule.STOPS_WITHOUT, !isWrong, "a tab is stopped with the volume", tab)
  }
  private lookAtLeader(tab: Tab): void {
    const isUnheard = tab.leads && tab.clearedUnheard
    if (isUnheard) this.reach(Known.CLEARED_UNHEARD)
    const staysOld = tab.leads && isOld(tab) && !isUnheard
    const openingMs = tab.clearedOpening ? OPENING_MS : 0
    const cause = "a page leads after a clear"
    this.within(Rule.OLD_ENDS, tab, staysOld, CLEARED_MS + openingMs, cause)
    const hasNone = tab.leads && !isOld(tab) && !tab.holder
    const lasted = this.count(Rule.LEADS_WITH_VOLUME, tab, hasNone)
    const waitsForDead = this.waitsForDead(tab)
    if (waitsForDead && lasted > LAG_MS) this.reach(Known.WAITS_FOR_THE_DEAD)
    const limit = limitOf(tab, waitsForDead)
    this.check(
      Rule.LEADS_WITH_VOLUME,
      lasted <= limit,
      "a page says it leads without the volume",
      tab,
    )
  }
  private lookAtWaiting(tab: Tab): void {
    const { state, isInLine, isSeen } = tab
    const holder = this.holderFor(tab)
    const isWaiting = isSeen && holder !== undefined && holder !== tab
    const isTold = state.role === Role.Follower || state.wait === Wait.SuspendedLeader
    const cause = "a seen tab waits for one that says nothing, and does not say so"
    // It may have waited for its own volume first.
    const patienceMs = 2 * RETURN_MS + SILENCE_MS + 2 * LAG_MS
    this.within(Rule.SAYS_SILENT, tab, isWaiting && !isTold, patienceMs, cause)
    if (isWaiting && !holder.isRunning && state.wait === Wait.SuspendedLeader)
      this.reach(Witness.WAITED_FOR_STOPPED)
    const hidden = "a tab that nobody looks at waits for the volume"
    this.within(Rule.HIDDEN_LEAVES_LINE, tab, !isSeen && isInLine, RETURN_MS + LAG_MS, hidden)
    // For a dead Worker it may wait only as long as `lookAtLeader` allows.
    const isSettled =
      !isSeen ||
      (tab.leads && tab.isReady && tab.holder !== undefined) ||
      this.leaderOf(tab) !== undefined
    if (isSeen && this.waitsForDead(tab)) return
    if (isSeen && this.isHeldForLong(tab)) return isSettled ? undefined : this.reach(Excuse.HELD_UP)
    const openingMs = tab.clearedOpening ? OPENING_MS : 0
    const limitMs = SETTLE_MS + openingMs + (this.hasOldRival(tab) ? HANDOFF_MS : 0)
    this.within(Rule.SETTLES, tab, !isSettled, limitMs, `a seen tab stays ${state.role}`)
  }
  /** Its start was given up, and its disk Worker was ended by the browser or by the page. See `Known.WAITS_FOR_THE_DEAD`. */
  private waitsForDead(tab: Tab): boolean {
    const isGivenUp = tab.isStarting && tab.wasHidden && tab.kind.parks
    return isGivenUp && tab.leads && !tab.holder && (tab.hasCrashed || tab.isDiskEnding)
  }
  /** In the eyes of `tab`: after a clear, Chromium has other locks for new pages. */
  private holderFor(tab: Tab): Tab | undefined {
    const name = holderIn(tab.page.locks)
    return this.site.tabs.find(
      ({ page }) =>
        page.actor.name === name || page.workers.some(({ actor }) => actor.name === name),
    )
  }
  /** A tab from before a clear has the new file open, with a lock that means nothing to `tab`. See `Known.OLD_TAB_HAS_NEW_FILE`. */
  private hasOldRival(tab: Tab): boolean {
    return this.site.tabs.some(
      (other) =>
        other !== tab &&
        other.clearedOpening &&
        other.isOpen &&
        other.holder !== undefined &&
        other.holder.locks !== tab.page.locks,
    )
  }
  /** The same, now or just before: a tab that can't open the file has to end its disk Worker before it says so. */
  private hadOldRival(tab: Tab): boolean {
    return this.hasOldRival(tab) || this.site.now - tab.oldRivalAt <= ENDING_MS
  }
  /** Another tab has the volume, or had it just now. A tab with locks from before a clear also has a rival in one with the present ones. */
  private hasRival(tab: Tab): boolean {
    const since = this.site.now - LAG_MS
    const { locks } = this.site
    return this.site.tabs.some(
      (other) =>
        other !== tab && (other.hadLockIn(tab.page.locks, since) || other.hadLockIn(locks, since)),
    )
  }
  /** Whoever has the volume can't answer, or doesn't know that its files are gone. Nobody else can do anything about it. */
  private isHeldForLong(tab: Tab): boolean {
    if (!tab.leads && this.hasOldRival(tab)) return true
    const holder = this.holderFor(tab)
    if (!holder || holder === tab || !holder.isOpen) return false
    return !holder.isRunning || holder.clearedUnheard
  }
  /** The tab that it follows, if that one has the volume. One that hasn't heard of a clear thinks so too. */
  private leaderOf(tab: Tab): Tab | undefined {
    if (tab.state.role !== Role.Follower) return undefined
    const leader = this.site.tabOf(tab.state.leaderId)
    const isTrue = leader && (this.holderFor(tab) === leader || leader.clearedUnheard)
    return isTrue ? leader : undefined
  }
  private lookAtFollower(tab: Tab): void {
    const leader = this.leaderOf(tab)
    const isOther = leader?.kind.isNewer !== tab.kind.isNewer
    if (!leader?.isRunning || !leader.leads) return
    if (isOther) this.reach(Witness.OTHER_VERSION)
    const { wait } = tab.state
    const right = isOther ? Wait.OtherVersion : waitFor(leader)
    const cause = `a follower says "${wait}" of a leader for whom "${right}" is right`
    this.within(Rule.KNOWS_READY, tab, wait !== right, LAG_MS, cause)
    const isBlind = !isOther && tab.page.actor.program.seen() !== leader.published
    const blind = "a follower does not see what its leader has published"
    this.within(Rule.SEES_PUBLISHED, tab, isBlind, LAG_MS, blind)
  }

  private reach(state: Witness | Excuse | Known): void {
    if (this.reached.has(state)) return
    this.reached.add(state)
    this.world.sometimes(state)
  }
  private count(rule: Rule, tab: Tab, isWrong: boolean): number {
    const key = `${rule} ${tab.name}`
    const lasted = isWrong ? (this.wrong.get(key) ?? 0) + LOOK_MS : 0
    this.wrong.set(key, lasted)
    return lasted
  }
  private within(rule: Rule, tab: Tab, isWrong: boolean, limitMs: number, cause: string): void {
    this.check(rule, this.count(rule, tab, isWrong) <= limitMs, cause, tab)
  }
}
