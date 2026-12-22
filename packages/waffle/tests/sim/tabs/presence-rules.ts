import { workspaceLockName } from "../../../vfs/diskfs/workspace-lock.ts"
import {
  LeaderPhase,
  leaderLockName,
  PresenceMessageKind,
  type PresenceMessage,
} from "../../../vfs/ownership/presence-protocol.ts"
import type { PresenceState } from "../../../vfs/ownership/presence.ts"
import type { Browser, World } from "../simulator.ts"
import { opensAcrossClear } from "./known-defects.ts"
import { WORKSPACE } from "./light-protocol.ts"
import { Told, type Tab } from "./tab.ts"

export const PresenceRule = {
  /** A page says it leads only once its runtime has the workspace. */
  ONE_LEADER: "tabs.only-an-owner-says-it-leads",
  /** Told that it lost its storage or its lock, a page no longer says that it leads. */
  AFTER_LOSS: "tabs.silent-once-told-of-a-loss",
  /** Whoever has the files open also has the workspace lock, and nobody else has them. */
  ONE_WRITER: "tabs.one-writer",
  /** A page nobody sees starts no runtime. */
  STARTS_VISIBLE: "tabs.only-a-visible-page-starts",
  /** A page that started a runtime before a clear, and can know that, gives up at once. */
  OLD_GIVES_UP: "tabs.an-old-page-gives-up",
  /** Presence ends with an error only for a reason the user can be told. */
  ENDS_EXPLAINED: "tabs.ends-are-explained",
  /** Files made after a clear last, but for the cases no message can tell apart. */
  NEW_FILES_LAST: "tabs.new-files-survive-an-old-page",
} as const

export const PresenceWitness = {
  /** The browser had taken the leader lock away, and the page answered before it was told. */
  ANSWER_BEFORE_REJECTION: "tabs.probe-answered-before-the-lock-rejection",
  /** The runtime had parked, and the page answered before it was told. */
  ANSWER_BEFORE_PARKED: "tabs.probe-answered-before-the-park-was-known",
} as const

export const WORKSPACE_LOCK = workspaceLockName(WORKSPACE)
export const LEADER_LOCK = leaderLockName(WORKSPACE)

/** So many refusals in a row, and the leader gives up. */
const REFUSALS = 7

export class PresenceRules {
  /** An old page could not answer for a while, or left its mark behind: new files may go. */
  private wipeExplained = false
  /** Files made after a clear went with those of an old page. */
  private isWiped = false

  constructor(
    private readonly world: World,
    private readonly browser: Browser,
  ) {}

  /** `tab` was suspended or busy. If it has a runtime, a page that opened meanwhile could not know. */
  unheard(tab: Tab): void {
    if (tab.outdated && tab.kernel?.actor.alive) this.wipeExplained = true
  }

  /** `tab` says in `localStorage` that it led. After a clear that is the new pages' mark. */
  remembered(tab: Tab): void {
    if (tab.outdated) this.wipeExplained = true
  }

  posted(tab: Tab, message: PresenceMessage): void {
    if (message.kind !== PresenceMessageKind.Here || message.phase === LeaderPhase.Ending) return
    if (message.phase === LeaderPhase.Ready) tab.ready()
    const { world } = this
    const owner = this.browser.holderOf(WORKSPACE_LOCK, tab.page.name)
    const isOwner = owner !== undefined && owner === tab.kernel?.actor.name
    const detail = `${tab.describe()}; ${owner ?? "nobody"} has the workspace`
    const cause = "a page said it leads before its runtime had the workspace"
    world.always(PresenceRule.ONE_LEADER, tab.told !== Told.NOTHING, cause, detail)
    const owns = tab.told === Told.OWNS
    world.always(
      PresenceRule.AFTER_LOSS,
      owns,
      "a page said it leads after it heard that its storage went",
      detail,
    )
    world.always(
      PresenceRule.AFTER_LOSS,
      tab.hasLeaderLock,
      "a page said it leads after it heard that its leader lock went",
      detail,
    )
    if (this.browser.holderOf(LEADER_LOCK, tab.page.name) !== tab.page.name)
      world.sometimes(PresenceWitness.ANSWER_BEFORE_REJECTION)
    if (!isOwner && tab.kernel?.actor.alive) world.sometimes(PresenceWitness.ANSWER_BEFORE_PARKED)
  }

  /** `tab` has dealt with `message`. */
  handled(tab: Tab, message: PresenceMessage): void {
    if (message.kind !== PresenceMessageKind.Lost) return
    const isTold = tab.outdated && tab.launched && tab.news.provesOld.has(message.leaderId)
    const cause = "a page from before a clear went on after its leader's storage was gone"
    this.world.always(PresenceRule.OLD_GIVES_UP, !isTold || tab.isEnded, cause, tab.describe())
  }

  starts(tab: Tab, isShown: boolean): void {
    const cause = "a hidden page started its runtime"
    this.world.always(PresenceRule.STARTS_VISIBLE, isShown, cause, tab.describe())
  }

  /** Look at who has the files, after each step that may change it. */
  checkFiles(tabs: readonly Tab[]): void {
    const open = tabs.filter((tab) => tab.kernel?.files?.isOpen)
    const current = open.filter(({ kernel }) => kernel!.files!.own)
    const detail = current.map((tab) => tab.describe()).join("; ")
    this.world.always(
      PresenceRule.ONE_WRITER,
      current.length <= 1,
      "two kernels have the workspace's files open",
      detail,
    )
    const wiped = open.filter(({ kernel }) => kernel!.files!.isWiped)
    if (wiped.length > 0) this.isWiped = true
    this.world.always(
      PresenceRule.NEW_FILES_LAST,
      wiped.length === 0 || this.wipeExplained || tabs.some(opensAcrossClear),
      "an old page closed its files after a new page had made others",
      wiped.map((tab) => tab.describe()).join("; "),
    )
  }

  /** `isExpected` if the suite itself knows why the presence of `tab` ends. */
  ended(tab: Tab, { error }: PresenceState, tabs: readonly Tab[], isExpected: boolean): void {
    if (!error) {
      const cause = "presence ended by itself, without an error"
      this.world.always(PresenceRule.ENDS_EXPLAINED, tab.left, cause, tab.describe())
      return
    }
    const explained =
      isExpected ||
      tab.outdated ||
      tab.kernelCrashed ||
      tab.refused >= REFUSALS ||
      // Every page that saw those files is as outdated as one from before the clear.
      this.isWiped ||
      // A leader from before the clear said so for a check from before, and only then lost its files.
      tabs.some((old) => old.outdated && old !== tab && wasOneOf(old, tab.news.provesOld))
    this.world.always(
      PresenceRule.ENDS_EXPLAINED,
      explained,
      `presence ended with: ${error.message}`,
      tab.describe(),
    )
  }
}

/** Whether `tab` took part as one of `ids`. */
function wasOneOf(tab: Tab, ids: ReadonlySet<string>): boolean {
  return Array.from(ids).some((id) => tab.was(id))
}
