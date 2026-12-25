/** One tab: what the suite did to it, what its browser knows of it, and what the page says. */
import { Head } from "../../../kernel/core.ts"
import { DiskHold, FileState } from "../../../kernel/core-ts/files/src/shared/layout.ts"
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
  isClosed = false
  /** The browser keeps its page for the way back. */
  isKept = false
  /** The app's start was called and has not settled. */
  isStarting = false
  /** Asked to leave the workspace. */
  hasLeft = false
  /** That is still under way. */
  isLeaving = false
  /** Its disk Worker was ended by the browser. */
  hasCrashed = false
  /** Clears of the site's data that its page has lived through. */
  clears = 0
  /** The same since it began its last runtime. */
  runtimeClears = 0
  /** Since its last start. */
  wasHidden = false
  /** Settled when its page has heard that it is hidden. */
  hiding: Promise<void> = Promise.resolve()
  /** It was seen again during its last save. See `Known.TWO_LEAD`. */
  hurriedBack = false
  /** When the browser stopped it, its last save was not done, or it waited for the volume. See `Known.STOPPED_IN_LINE`. */
  stoppedSaving = false
  stoppedInLine = false
  /** It was left while its runtime was starting. See `Known.KEPT_WHILE_STARTING`. */
  leftStarting = false
  /** The site's data went after the app's start was called, and before it had opened the volume. See `Known.CLEARED_WHILE_OPENING`. */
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
  /** The site's data is gone, and with it the files that its runtime has open. `hasHeard`: its page was told before. */
  isCleared(hasHeard: boolean): void {
    this.clears++
    this.clearedOpening ||= this.isStarting && !this.words
    if (!this.words) return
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
  /** Whether the page or one of its Workers waits for the volume. */
  get isInLine(): boolean {
    const workers = this.page.workers.filter(({ isEnding }) => !isEnding)
    return [this.page, ...workers].some(({ actor, locks }) =>
      locks.queued(LOCK).includes(actor.name),
    )
  }
  private word(at: Head): number | undefined {
    return this.words && Atomics.load(this.words, at)
  }
  /** Its disk Worker does the last save before it gives the file up. */
  get isSavingLast(): boolean {
    return (
      this.word(Head.DISK_HOLD) === DiskHold.LET_GO && this.word(Head.FILE_STATE) === FileState.OPEN
    )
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
