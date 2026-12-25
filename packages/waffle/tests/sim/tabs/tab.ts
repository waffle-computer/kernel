/** One tab: what the suite did to it, what its browser knows of it, and what the page says. */
import { Head } from "../../../kernel/core.ts"
import { PresenceRole as Role, type PresenceState } from "../../../kernel/page/types/tabs.ts"
import type { FakeLocks } from "../engine.ts"
import type { Page, Worker } from "./browser/browser.ts"
import type * as pageProgram from "./page-program.ts"
import { WORKSPACE } from "./protocol.ts"

export type PageProgram = typeof pageProgram
export interface TabKind {
  readonly name: string
  /** It gives its volume up when it is hidden, as on a phone. */
  readonly parks: boolean
  /** Its page has a later version of the messages. */
  readonly isNewer: boolean
}
/** The browser's lock of the workspace's volume. */
const LOCK = `volume:${WORKSPACE}`
export const holderIn = (locks: FakeLocks): string | undefined => locks.holder(LOCK)

const isQueued = ({ actor, locks }: Pick<Worker, "actor" | "locks">): boolean =>
  locks.queued(LOCK).includes(actor.name)

export class Tab {
  /** What the page says. */
  state: PresenceState = { role: Role.Joining }
  /** Every id under which the page has said that it leads. */
  id: string | undefined
  /** The app's start has answered, and nothing has ended since. */
  isReady = false
  published: number | undefined
  /** The words of its last runtime. */
  words: Int32Array | undefined

  /** So many listeners its page had before it joined. */
  listened = 0

  // What was done to it

  isSeen: boolean
  timesShown = 0
  isClosed = false
  /** The browser keeps its page for the way back. */
  isKept = false
  /** So many runtimes it has begun. */
  starts = 0
  /** The app's start was called and has not settled. */
  isStarting = false
  /** It has said that something was not saved. */
  hasReported = false
  /** It left the workspace with a runtime, and without the volume. Then it has to say what it could not save. */
  leftWithout = false
  /** The same for one that was left in a hurry. See `Known.TWO_LEAD`. */
  mustReport = false
  /** Asked to leave the workspace. */
  hasLeft = false
  /** That is still under way. */
  isLeaving = false
  /** The disk Worker of its last start was ended by the browser. */
  hasCrashed = false
  /** Clears of the site's data that its page has lived through. */
  clears = 0
  /** The same since it began its last runtime. */
  runtimeClears = 0
  /** Since its last start. */
  wasHidden = false
  /** Settled when its page has heard that it is hidden. */
  hiding: Promise<void> = Promise.resolve()
  /** Its disk Worker has told the page that it is there. */
  hasDiskSpoken = false
  /** Its disk Worker is at work on a save. */
  isSaving = false
  /** Its disk Worker has opened the workspace's file, now or before. */
  hasFile = false
  isFileOpen = false
  /** So many of its changes are in the workspace's file. */
  savedChanges = 0
  /** When it was last seen again although its disk Worker still had the volume, in ms. See `Known.TWO_LEAD`. */
  hurriedAt = -Infinity
  /** It has lost the volume just after that. */
  hasHurried = false
  /** It lost the volume while its page could do nothing. See `Known.FOLLOWS_THE_LAST`. */
  lostUnaware = false
  /** When it last had the volume, in ms, and which of the browser's locks that was. */
  heldAt = -Infinity
  private heldIn: FakeLocks | undefined
  /** When a tab from before a clear last had the new file, in ms. See `Known.OLD_TAB_HAS_NEW_FILE`. */
  oldRivalAt = -Infinity
  /**
   * When the browser stopped it, its disk Worker was at work on a save, or was waiting to have the volume again. See
   * `Known.STOPPED_IN_LINE`.
   */
  stoppedSaving = false
  stoppedInLine = false
  /** The same for one that had the lock, but not its file. See `Known.STOPPED_WHILE_OPENING`. */
  stoppedOpening = false
  /** The same for a page that was looking whether somebody has the volume. See `Known.STOPPED_WHILE_ASKING`. */
  stoppedAsking = false
  /** It was left while its runtime was starting. See `Known.KEPT_WHILE_STARTING`. */
  leftStarting = false
  /** The site's data went while it was opening the volume's file, for the first time or once more. See `Known.CLEARED_WHILE_OPENING`. */
  clearedOpening = false
  /** When its runtime has opened its files, in ms. */
  openedAt = 0
  /** Its page had no database open when the clear began, and no save has asked for its file since. See `Known.CLEARED_UNHEARD`. */
  clearedUnheard = false

  constructor(
    readonly page: Page<PageProgram>,
    readonly kind: TabKind,
    isHidden: boolean,
  ) {
    this.isSeen = !isHidden
  }
  hasOpened(): void {
    this.hasFile = this.isFileOpen = true
  }
  /** The site's data is gone, and with it the files that its runtime has open. `hasHeard`: its page was told before. */
  isCleared(hasHeard: boolean): void {
    this.clears++
    const opensAgain = this.holder !== undefined && !this.isFileOpen
    this.clearedOpening ||= opensAgain || (this.isStarting && !this.words)
    if (!this.hasFile) return
    this.runtimeClears++
    this.clearedUnheard ||= !hasHeard
  }
  get name(): string {
    return this.page.actor.name
  }
  get isOpen(): boolean {
    return !this.isClosed
  }
  get hasEnded(): boolean {
    return this.state.role === Role.Ended
  }
  get leads(): boolean {
    return this.state.role === Role.Leader
  }
  /** Its page can do something now. */
  get isRunning(): boolean {
    const { isStopped, isBusy, standing } = this.page
    return this.isOpen && !isStopped && !isBusy && !standing
  }
  /** The disk Worker that has the volume's lock. */
  get holder(): Worker | undefined {
    return this.page.workers.find(({ actor, locks }) => holderIn(locks) === actor.name)
  }
  lookAtLock(now: number): void {
    const { holder } = this
    if (!holder) return
    this.heldAt = now
    this.heldIn = holder.locks
  }
  /** Whether it has the volume by these locks, or by any, or had it at this time or later. */
  hadLockIn(locks: FakeLocks | undefined, since: number): boolean {
    const isMeant = (own: FakeLocks | undefined): boolean =>
      own !== undefined && own === (locks ?? own)
    return isMeant(this.holder?.locks) || (isMeant(this.heldIn) && this.heldAt >= since)
  }
  /** Whether the browser's lock is with the page itself, or with a disk Worker that nobody has ended. */
  get hasVolume(): boolean {
    const { actor, locks } = this.page
    return holderIn(locks) === actor.name || this.holder?.isEnding === false
  }
  /** Whether the page has the lock only to look whether it is free. Whoever wants the volume for itself has it alone. */
  get isAsking(): boolean {
    const { actor, locks } = this.page
    return holderIn(locks) === actor.name && locks.mode(LOCK) === "shared"
  }
  /** Whether the page or one of its Workers waits for the volume. */
  get isInLine(): boolean {
    return isQueued(this.page) || this.isDiskInLine
  }
  /** Whether a disk Worker does. */
  get isDiskInLine(): boolean {
    return this.page.workers.some((worker) => !worker.isEnding && isQueued(worker))
  }
  /** The page has ended a disk Worker, and the browser lets it go on for a moment. */
  get isDiskEnding(): boolean {
    return this.page.workers.some(({ actor, isEnding }) => isEnding && actor.alive)
  }
  /** So many changes its programs have made. */
  get changes(): number {
    return this.words ? Atomics.load(this.words, Head.CHANGES) : 0
  }

  describe(): string {
    const { state, page } = this
    const facts = [
      state.role,
      state.wait && `waits: ${state.wait}`,
      state.leaderId && `leader ${state.leaderId.slice(0, 8)}`,
      this.isSeen ? "seen" : "hidden",
      page.isStopped && "stopped",
      page.isBusy && "busy",
      this.isClosed && "closed",
      this.clears > 0 && "from before a clear",
      this.holder && "has the volume",
      this.isInLine && "in line for the volume",
    ].filter(Boolean)
    return `${this.name}: ${facts.join(", ")}`
  }
}
