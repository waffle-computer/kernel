/**
 * The rules, and how they are checked. Who has the volume comes from the browser's lock, and what a page has to know from what the
 * suite did. What a page says is only ever compared with that.
 */
import { PresenceRole as Role, PresenceWait as Wait } from "../../../kernel/page/types/tabs.ts"
import type { World } from "../engine.ts"
import { Known } from "./known.ts"
import { TabsRule as Rule, TabsWitness as Witness } from "./names.ts"
import { Over } from "./protocol.ts"
import { holderIn, type Tab } from "./tab.ts"

/** So often all tabs are looked at. */
export const LOOK_MS = 20
/** What one tab does reaches another one within this. It takes several messages, and each of them its time. */
const LAG_MS = 300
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
  /** The tab whose page has led under this id. */
  tabOf(id: string | undefined): Tab | undefined
}

const BROWSERS_ERROR = /^volume shared: (NotFound|Unknown|NoModificationAllowed)Error/

type Reasons = readonly (readonly [says: RegExp, isTrue: (tab: Tab) => boolean])[]
const waitFor = ({ isReady }: Tab): Wait | undefined => (isReady ? undefined : Wait.Leader)
/** Its runtime is from before a clear of the site's data. */
const isOld = ({ runtimeClears }: Tab): boolean => runtimeClears > 0
const isHarmed = (tab: Tab): boolean => tab.clears > 0 || tab.hasCrashed
const LEFT = [/left the workspace/, (tab: Tab) => tab.hasLeft || isHarmed(tab)] as const
const REASONS: Readonly<Record<Over, Reasons>> = {
  [Over.Lease]: [
    LEFT,
    [/parked its storage/, (tab) => tab.page.window.isAway],
    [/no longer holds/, (tab) => isHarmed(tab) || tab.wasHidden],
  ],
  [Over.Start]: [
    LEFT,
    [/hid before/, (tab) => tab.page.window.isAway],
    [/Another page leads/, () => true],
    [/no longer holds/, (tab) => isHarmed(tab) || tab.wasHidden],
  ],
}

export class Rules {
  private readonly reached = new Set<Witness | Known>()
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
    this.check(Rule.ONE_WRITER, builds === last, "a tab writes over what it has not read", tab)
  }
  starts(tab: Tab): void {
    this.check(Rule.STARTS_SEEN, !tab.page.window.isHidden, "a page that nobody looks at starts its runtime", tab)
  }
  over(tab: Tab, what: Over, reason: unknown): void {
    const { message = "" } = (reason ?? {}) as Partial<Error>
    const isTold = REASONS[what].some(([says, isTrue]) => says.test(message) && isTrue(tab))
    this.check(Rule.TELLS_WHY, isTold, `a ${what} ends with "${message}"`, tab)
  }
  ended(tab: Tab): void {
    const { error } = tab.state
    if (!error) return this.check(Rule.TELLS_WHY, tab.hasLeft, "a presence ends by itself", tab)
    if (tab.clearedOpening && BROWSERS_ERROR.test(error.message))
      return this.reach(Known.CLEARED_WHILE_OPENING)
    if (this.site.browser.isBroken && /Restart the browser/.test(error.message)) return
    const isTold = (tab.clears > 0 && /cleared/.test(error.message)) || tab.hasCrashed
    this.check(Rule.TELLS_WHY, isTold, `a presence ends with "${error.message}"`, tab)
  }
  /** Nobody else would hear that something was not saved. */
  reports(tab: Tab, error: unknown): void {
    this.check(Rule.SAVES_ALL, isHarmed(tab), `a page reports: ${String(error)}`, tab)
  }
  private check(rule: Rule, holds: boolean, cause: string, tab?: Tab): void {
    this.world.always(rule, holds, cause, holds ? "" : this.describe(tab))
  }
  describe(first?: Tab): string {
    const others = this.site.tabs.filter((tab) => tab !== first && (tab.isOpen || tab.holder))
    return (first ? [first] : []).concat(others).map((tab) => tab.describe()).join("; ")
  }

  // Over time

  look(): void {
    const open = this.site.tabs.filter(({ isOpen }) => isOpen)
    for (const tab of open) this.lookAt(tab)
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
    const hasVolume = tab.holder !== undefined && !tab.holder.isEnding
    const givesUp = tab.kind.parks || tab.isKept
    const isWrong = givesUp && hasVolume && !tab.stoppedSaving
    if (isWrong && tab.stoppedInLine) return this.reach(Known.STOPPED_IN_LINE)
    if (isWrong && tab.isKept && tab.leftStarting && !tab.kind.parks)
      return this.reach(Known.KEPT_WHILE_STARTING)
    this.check(Rule.STOPS_WITHOUT, !isWrong, "a tab is stopped with the volume", tab)
  }
  private lookAtLeader(tab: Tab): void {
    const isUnheard = tab.leads && tab.clearedUnheard
    if (isUnheard) this.reach(Known.CLEARED_UNHEARD)
    const staysOld = tab.leads && isOld(tab) && !isUnheard
    this.within(Rule.OLD_ENDS, tab, staysOld, CLEARED_MS, "a page leads after a clear")
    const hasNone = tab.leads && !isOld(tab) && !tab.holder
    if (!hasNone && !tab.leads) tab.hurriedBack = false
    const lasted = this.count(Rule.LEADS_WITH_VOLUME, tab, hasNone)
    if (tab.hurriedBack && lasted > LAG_MS) this.reach(Known.TWO_LEAD)
    const limit = tab.hurriedBack ? 2 * RETURN_MS + LAG_MS : LAG_MS
    this.check(
      Rule.LEADS_WITH_VOLUME,
      lasted <= limit,
      "a page says it leads without the volume",
      tab,
    )
  }
  private lookAtWaiting(tab: Tab): void {
    const { state, isInLine, isSeen } = tab
    const isSilent = state.role === Role.Starting && isInLine
    const isLong = isSilent && state.wait === undefined
    const cause = "a tab waits in line and does not say for whom"
    this.within(Rule.SAYS_SILENT, tab, isLong, SILENCE_MS + LAG_MS, cause)
    if (isSilent && state.wait === Wait.SuspendedLeader)
      this.reach(Witness.WAITED_FOR_STOPPED)
    const hidden = "a tab that nobody looks at waits for the volume"
    this.within(Rule.HIDDEN_LEAVES_LINE, tab, !isSeen && isInLine, RETURN_MS + LAG_MS, hidden)
    if (isSeen && this.isHeldForLong(tab)) return
    const isSettled = !isSeen || (tab.leads && tab.holder !== undefined) || this.leaderOf(tab) !== undefined
    this.within(Rule.SETTLES, tab, !isSettled, SETTLE_MS, `a seen tab stays ${state.role}`)
  }
  /** In the eyes of `tab`: after a clear, Chromium has other locks for new pages. */
  private holderFor(tab: Tab): Tab | undefined {
    const name = holderIn(tab.page.locks)
    return this.site.tabs.find(
      ({ page }) => page.actor.name === name || page.workers.some(({ actor }) => actor.name === name),
    )
  }
  /** Whoever has the volume can't answer, or doesn't know that its files are gone. Nobody else can do anything about it. */
  private isHeldForLong(tab: Tab): boolean {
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

  private reach(state: Witness | Known): void {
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
