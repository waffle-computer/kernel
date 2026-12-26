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
/** A disk Worker has one whose name begins so for as long as it has the volume. */
const TURN = "turn:"
/** A page that has time hears within this that it has the lock, and gives it back. */
const GIVES_BACK_MS = 20
/**
 * A page that has time takes the lock within this after it has seen who has it. The answer takes 15 ms at most. The page can stand
 * still meanwhile, and time is counted in looks of 20 ms, so one look before that can count and one after it.
 */
const TAKES_MS = 40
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
  /** The app's start was called and has not settled. */
  isStarting = false
  /** It has said that something was not saved. */
  hasReported = false
  /** It left the workspace with a runtime, and without the volume. Then it has to say what it could not save. */
  leftWithout = false
  /** Asked to leave the workspace. */
  hasLeft = false
  /** That is still under way. */
  isLeaving = false
  /** The disk Worker of its last start was ended by the browser. */
  hasCrashed = false
  /** The browser has begun to clear the site's data since its page was opened, or was at it then. */
  hasClearBegun = false
  /** The same since it began its last runtime. */
  hasRuntimeClearBegun = false
  /** Its page has asked the browser to take the volume's lock away from whoever has it. */
  private hasTaken = false
  /** For how long its page could do something since it has the volume's lock itself, in ms. */
  private heldFreeMs = 0
  /** The same since it asked who has which lock, and a disk Worker that it had ended had the volume. */
  private sawFreeMs = Infinity
  /** The page of another tab took the volume's lock away from its disk Worker, which lives on. See `Known.TAKES_FROM_THE_NEXT`. */
  wasRobbed = false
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
  /** When it last had the volume, in ms, and which of the browser's locks that was. */
  heldAt = -Infinity
  private heldIn: FakeLocks | undefined
  /** The last wait in line of its disk Worker since it has parked: how long it was, and when it ended, in ms. */
  lineMs = 0
  lineAt = -Infinity
  private wasInLine = false
  /** The last looks at which its page could do something, in ms. */
  private readonly ranAt: number[]
  /** When the browser stopped it, its disk Worker was at work on a save. */
  stoppedSaving = false
  /** The site's data went while it was opening the volume's file, for the first time or once more. */
  clearedOpening = false

  constructor(
    readonly page: Page<PageProgram>,
    readonly kind: TabKind,
    isHidden: boolean,
    /** In ms. */
    openedAt: number,
  ) {
    this.isSeen = !isHidden
    this.ranAt = [openedAt]
  }
  /** A Worker that the page has ended can still open the file, or close it. That says nothing about the runtime after it. */
  hearsOfFile(client: string, isOpen: boolean): void {
    const worker = this.page.workers.at(-1)
    if (worker?.actor.name !== client || (isOpen && worker.isEnding)) return
    this.isFileOpen = isOpen
    this.hasFile ||= isOpen
  }
  /** The site's data is gone, and with it the files that its runtime has open. */
  isCleared(): void {
    this.clears++
    const opensAgain = this.holder !== undefined && !this.isFileOpen
    const isOpening = opensAgain || (this.isStarting && !this.words)
    // One that waits for the lock has the folder from before, and can tell once it has the lock.
    this.clearedOpening ||= isOpening && !this.isDiskInLine
    if (this.hasFile) this.runtimeClears++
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
  /** Called every `passedMs`. */
  lookAtLock(now: number, passedMs: number): void {
    const { holder } = this
    this.lookAtLine(now, passedMs)
    if (this.isRunning && passedMs > 0) this.ranAt.push(now)
    const freeMs = this.isRunning ? passedMs : 0
    this.sawFreeMs += freeMs
    this.heldFreeMs = this.isPageHolder ? this.heldFreeMs + freeMs : 0
    if (!holder) return
    this.wasRobbed = false
    this.heldAt = now
    this.heldIn = holder.locks
  }
  /** What the page knows can be from then, if it hears of everything within `lagMs` of its own time. */
  knowsSince(now: number, lagMs: number, everyMs: number): number {
    const looks = Math.ceil(lagMs / everyMs)
    if (this.ranAt.length > looks) this.ranAt.splice(0, this.ranAt.length - looks)
    return Math.min(now - lagMs, this.ranAt[0]!)
  }
  /** It has given its volume up. How long it once waited for it says nothing about the way back. */
  hasParked(): void {
    this.lineMs = 0
  }
  /** Its page takes this lock away from whoever has it. */
  takes(lock: string): void {
    this.hasTaken ||= lock === LOCK
  }
  /** Its page asks who has which lock. */
  looksAtLocks(): void {
    if (this.holder?.isEnding) this.sawFreeMs = 0
  }
  /** Its page has the volume's lock, which it took away from somebody, and had no time since then. See `Known.STOPPED_TAKING`. */
  get hasJustTaken(): boolean {
    return this.hasTaken && this.isPageHolder && this.heldFreeMs <= GIVES_BACK_MS
  }
  /** The page of `thief` takes this lock away. It means its own disk Worker, which had the lock when it looked. */
  isRobbedBy(thief: Tab, lock: string): boolean {
    const { holder } = this
    const isMine = holder?.isEnding === false && holder.locks === thief.page.locks
    const isMistaken = thief !== this && thief.sawFreeMs <= TAKES_MS
    const isRobbed = lock === LOCK && isMine && isMistaken
    this.wasRobbed ||= isRobbed
    return isRobbed
  }
  private lookAtLine(now: number, passedMs: number): void {
    const isWaiting = this.isDiskInLine
    if (isWaiting && !this.wasInLine) this.lineMs = 0
    this.wasInLine = isWaiting
    if (!isWaiting) return
    this.lineMs += passedMs
    this.lineAt = now
  }
  /** Whether it has the volume by these locks, or had it at this time or later. */
  hadLockIn(locks: FakeLocks, since: number): boolean {
    return this.holder?.locks === locks || (this.heldIn === locks && this.heldAt >= since)
  }
  /** Whether the browser's lock is with the page itself, or with a disk Worker that nobody has ended. */
  get hasVolume(): boolean {
    return this.isPageHolder || this.holder?.isEnding === false
  }
  private get isPageHolder(): boolean {
    return holderIn(this.page.locks) === this.name
  }
  private get isDiskInLine(): boolean {
    return this.page.workers.some((worker) => !worker.isEnding && isQueued(worker))
  }
  /** Whether one of its Workers waits for the volume, or its page for whoever has it. */
  get isInLine(): boolean {
    const { actor, locks } = this.page
    return this.isDiskInLine || locks.waitsFor(actor.name).some((name) => name.startsWith(TURN))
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
