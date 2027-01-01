/** One tab: what the suite did to it, what its browser knows of it, and what the page says. */
import { Head } from "../../../kernel/tables/store.ts"
import { PresenceRole as Role, type PresenceState } from "../../../kernel/page/types/tabs.ts"
import type { FakeLocks } from "../engine.ts"
import type { Page, Worker } from "./browser/browser.ts"
import { NO_REASON } from "./names.ts"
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
/**
 * A page that has time hears within this that it has the lock, and gives it back. That takes 15 ms at most. The page can stand still
 * meanwhile, and time is counted in looks of 20 ms, so one look before that can count and one after it.
 */
const GIVES_BACK_MS = 40
/** After a save a disk Worker looks for more to do, and hears an answer or two before it gives a volume up that nobody needs. */
const GIVES_UP_MS = 40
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
  /** Its page has taken the volume's lock away from somebody, and hasn't given it back. */
  private hasTaken = false
  /** For how long its page could do something since then, in ms. */
  private takenFreeMs = 0
  /** Clears of the site's data that its page has lived through. */
  clears = 0
  /** The same since it began its last runtime. */
  runtimeClears = 0
  /** Since its last start. */
  wasHidden = false
  /** Settled when its page has heard that it is hidden. */
  hiding: Promise<void> = Promise.resolve()
  /** Its page has heard that the disk Worker is there, and the Worker has the answer. */
  hasHeardDisk = false
  /** Its disk Worker is at work on a save. */
  isSaving = false
  /** Its disk Worker has opened the workspace's file, now or before. */
  hasFile = false
  isFileOpen = false
  /**
   * Its disk Worker was refused the site's files, because they were broken, and each time no page could help that. The page hears of it
   * later, and by then another clear can have mended them.
   */
  isRefusedByChance: boolean | undefined
  /** Its last disk Worker has read the site's sign. */
  private hasSign = false
  /** The same, and a clear has begun since. So that Worker can tell. */
  private hasOldSign = false
  /** What Firefox said when it refused its last disk Worker an answer about its files, each time that one couldn't know of the clear. */
  private readonly refusals = new Set<string>()
  /** Since its last start, an old tab's question from before a clear has deleted the site's files. Nobody has told this one. */
  hasLostFiles = false
  /** So many of its changes are in the workspace's file. */
  savedChanges = 0
  /** When it last had the volume, in ms, and which of the browser's locks that was. */
  heldAt = -Infinity
  private heldIn: FakeLocks | undefined
  /** The last wait in line of its disk Worker since it has parked: how long it was, and when it ended, in ms. */
  lineMs = 0
  lineAt = -Infinity
  private wasInLine = false
  /** The looks at which its page could do something, in ms. */
  private readonly ranAt: number[]
  /** When its disk Worker was last done with a save, in ms. */
  savedAt = -Infinity
  /** When the browser stopped it, its disk Worker was at work on a save. */
  stoppedSaving = false
  /** Or it was just done with one. */
  stoppedAfterSave = false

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
  isRefused(client: string, isByChance: boolean): void {
    if (this.page.workers.at(-1)?.actor.name !== client) return
    this.isRefusedByChance = isByChance && this.isRefusedByChance !== false
  }
  /** It has a new disk Worker. */
  forgetsSign(): void {
    this.hasSign = this.hasOldSign = false
    this.refusals.clear()
  }
  readsSign(client: string): void {
    this.hasSign ||= this.page.workers.at(-1)?.actor.name === client
  }
  /** The page hears of it later. By then the Worker can have a new sign, and another clear can have begun. */
  isRefusedAnswer(client: string, error: DOMException | undefined): void {
    if (this.page.workers.at(-1)?.actor.name !== client || this.hasOldSign) return
    this.refusals.add(error ? String(error) : NO_REASON)
  }
  /** Its start can't know that there was a clear, and this message says what the browser said. */
  isRefusedUnawares(message: string): boolean {
    return !this.isReady && Array.from(this.refusals).some((says) => message.includes(says))
  }
  clearBegins(): void {
    this.hasClearBegun = this.hasRuntimeClearBegun = true
    this.hasOldSign ||= this.hasSign
  }
  /** The site's data is gone, and with it the files that its runtime has open. */
  isCleared(): void {
    this.clears++
    if (this.hasFile) this.runtimeClears++
  }
  /** `locks`: those of the tabs whose files these were. */
  losesFiles(locks: FakeLocks): void {
    this.hasLostFiles ||= this.page.locks === locks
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
  get hasLocks(): boolean {
    const { locks, workers } = this.page
    return (
      locks.entries(this.name) > 0 || workers.some(({ actor }) => locks.entries(actor.name) > 0)
    )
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
    this.hasTaken &&= this.isPageHolder
    if (this.isRunning) this.takenFreeMs += passedMs
    if (!holder) return
    this.heldAt = now
    this.heldIn = holder.locks
  }
  /** What the page knows can be from then, if it hears of everything within `lagMs` of its own time. */
  knowsSince(now: number, lagMs: number, everyMs: number): number {
    const looks = Math.ceil(lagMs / everyMs)
    return Math.min(now - lagMs, this.ranAt.at(-looks) ?? this.ranAt[0]!)
  }
  /** It has given its volume up. How long it once waited for it says nothing about the way back. */
  hasParked(): void {
    this.lineMs = 0
  }
  /** Its disk Worker begins with a save, or is done with it. */
  saves(isSaving: boolean, now: number): void {
    this.isSaving = isSaving
    if (!isSaving) this.savedAt = now
  }
  /** The browser stops its page and its Workers. */
  isStoppedAt(now: number): void {
    this.stoppedSaving = this.isSaving
    this.stoppedAfterSave = !this.isSaving && now - this.savedAt <= GIVES_UP_MS
  }
  /** Its page takes this lock away from whoever has it. */
  takes(lock: string): void {
    if (lock !== LOCK) return
    this.hasTaken = true
    this.takenFreeMs = 0
  }
  /** Its page has the volume's lock, which it took away from somebody. */
  get hasTakenItself(): boolean {
    return this.hasTaken && this.isPageHolder
  }
  /** The same, and it had no time since then to give it back. */
  get hasJustTaken(): boolean {
    return this.hasTakenItself && this.takenFreeMs <= GIVES_BACK_MS
  }
  /** The page has ended a disk Worker by `endedBy`, and that one was still there after `since`. Both in ms. */
  hasSlowWorker(endedBy: number, since: number): boolean {
    return this.page.workers.some(({ endingAt, goneAt }) => endingAt <= endedBy && goneAt >= since)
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
  /** One of its disk Workers waits for the volume. */
  get isDiskInLine(): boolean {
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
