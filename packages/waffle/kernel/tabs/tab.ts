/**
 * One tab of a workspace. Whoever has the volume's lock and its open file leads and runs all programs. Every other visible
 * tab has a disk Worker that waits in line for the same lock, and shows what the leader shows. So there is one question,
 * "have I got the file?", and the browser answers it. Messages between tabs only carry the view.
 */
import { createModuleWorker } from "../../browser/worker/source.ts"
import { SavesLost } from "../page/disk-errors.ts"
import type { DiskSetup } from "../page/disk-messages.ts"
import { tell } from "../page/own/callbacks.ts"
import { sourcesOf } from "../page/sources.ts"
import { System, type SystemOptions } from "../page/system.ts"
import { doubtFile, fileState, letGo, takeBack } from "../../store/disk/disk-hold.ts"
import { doubtUntilOld, lifeLock } from "../../store/disk/disk-watch.ts"
import type { StoreWords } from "../../store/disk/unsaved.ts"
import { whenReleased } from "../../store/disk/web-locks.ts"
import { FileState, Head } from "../tables/store.ts"
import { DiskLink, type DiskStarter } from "./disk-link.ts"
import { DiskNews, type FromDisk } from "./news.ts"
import { patiently } from "../../store/patience.ts"
import { type RecordBook, Records, type VolumeRecord } from "./record.ts"
import { isOver, Losses, type NoteStore } from "./unsaved.ts"
import { View } from "./view.ts"
import { changeOrLook, lookLater } from "../events/page-waits.ts"

/** The file is on its way out, or back. */
const ON_ITS_WAY: readonly FileState[] = [FileState.CLOSING, FileState.LEAVING, FileState.RETURNING]
export const TabState = {
  /** Another tab leads, or is just ending. */
  FOLLOWING: "following",
  STARTING: "starting",
  LEADING: "leading",
  /** The page is hidden and has given the volume up. Its programs are still in memory. */
  AWAY: "away",
  /** Visible again, waiting for the volume. */
  RETURNING: "returning",
  /** The site's data was cleared. Only a reload helps, because new Workers of this page would get other locks. */
  CLEARED: "cleared",
  CLOSED: "closed",
} as const
export type TabState = (typeof TabState)[keyof typeof TabState]

/** When things happened, by `Date.now()`, which all tabs share. */
export interface Times {
  lock?: number
  open?: number
  mounted?: number
  booted?: number
  /** Of that, reading the volume. */
  mountMs?: number
}

export interface TabOptions extends SystemOptions {
  /** On a computer a hidden tab goes on running and keeps the volume. A phone may stop it at any moment, so there it gives it up. */
  readonly keepsWhenHidden?: boolean
}
/** What a tab needs of the system that runs its programs. */
export interface TabSystem {
  readonly files: StoreWords
  /** It ended without the lock, and nobody gives that back any more. */
  readonly isCutShort: boolean
  stop(): Promise<unknown>
}
/** The page supplies the command runner for the system that holds the volume. */
type Run<S> = (system: S, script: string) => Promise<unknown>

/** What a tab needs of the browser. A test plays it. */
export interface TabBrowser<S extends TabSystem> extends DiskStarter {
  /** `onLost` is called when the browser ends the connection. */
  openRecords(onLost: () => void): Promise<RecordBook>
  /** Whether there are still any. Asking makes none. */
  hasRecords(): Promise<boolean>
  root(): Promise<FileSystemDirectoryHandle>
  boot(options: SystemOptions): Promise<S>
  readonly notes: NoteStore
}
const browserOfPage = ({ sources }: TabOptions): TabBrowser<System> => ({
  openRecords: (onLost) => Records.open(onLost),
  hasRecords: Records.areThere,
  root: () => navigator.storage.getDirectory(),
  startDisk: () => createModuleWorker(sources?.disk ?? sourcesOf("/").disk),
  whenGone: (life) => whenReleased(navigator.locks, lifeLock(life)),
  boot: (options) => System.boot(options),
  notes: sessionStorage,
})

/** So many starts that fail in a row are followed by the next one at once. After that it waits longer each time. */
const QUICK_TRIES = 3
const FIRST_PAUSE_MS = 250
const MOST_PAUSE_MS = 5000
const CHECK_MS = 5000
/** A page that is left waits this long at most for its last commit, which usually takes one flush. */
const LAST_COMMIT_MS = 200
/** WebKit loses some wake-ups of `Atomics.waitAsync`, so look this often without one. */
const LOOK_MS = 100

const pauseAfter = (failures: number): number =>
  failures <= QUICK_TRIES
    ? 0
    : Math.min(FIRST_PAUSE_MS * 2 ** (failures - QUICK_TRIES - 1), MOST_PAUSE_MS)

/** Is there a file of this name, whatever its store has put behind it? */
async function hasFile(root: FileSystemDirectoryHandle, file: string): Promise<boolean> {
  for await (const name of root.keys()) if (name.startsWith(file)) return true
  return false
}

/** What a tab finds in the browser before it can do anything. */
interface Found {
  readonly records: RecordBook
  readonly record: VolumeRecord
  readonly root: FileSystemDirectoryHandle
}
async function findVolume<S extends TabSystem>(
  browser: TabBrowser<S>,
  volume: string,
  onLost: () => void,
): Promise<Found> {
  const records = await browser.openRecords(onLost)
  try {
    return { records, record: await records.findOrMake(volume), root: await browser.root() }
  } catch (error) {
    records.close()
    throw error
  }
}

export class Tab<S extends TabSystem = System> {
  readonly id = crypto.randomUUID()
  state: TabState = TabState.FOLLOWING
  times: Times = {}
  /** What happened to this tab's programs, for the person who comes back to it. */
  readonly story: string[] = []
  system: S | undefined
  readonly view: View
  private disk: DiskLink | undefined
  /** Somebody may be looking. A tab that nobody sees does not take over. */
  private isSeen = true
  /** The page is left or its tab is closed, so it can end at any moment, also on a computer. */
  private isLeft = false
  /** What `close` answers, once somebody has called it. From then on the tab is left for good, whoever looks at it. */
  private closing: Promise<boolean> | undefined
  private readonly losses: Losses
  private records: RecordBook
  private readonly record: VolumeRecord
  private readonly root: FileSystemDirectoryHandle
  /** The number of commits when the file was last looked up. */
  private checkedAt: number | undefined
  /** A look that fails says nothing. */
  private readonly checks = setInterval(
    () => void this.checkFile().catch(() => undefined),
    CHECK_MS,
  )
  /** Starts that failed one after the other. */
  private failures = 0
  /** Settled when every system before the one that runs has ended, also those whose start was given up. */
  private ending: Promise<unknown> = Promise.resolve()
  private readonly changed = new Set<() => void>()
  private mounts = 0

  private constructor(
    readonly volume: string,
    { records, record, root }: Found,
    private readonly options: TabOptions,
    private readonly browser: TabBrowser<S>,
    private readonly run: Run<S>,
  ) {
    this.records = records
    this.record = record
    this.root = root
    this.losses = new Losses(browser.notes, volume)
    const { onError = console.error } = options
    this.view = new View(volume, this.id, ({ since, isInDoubt }) =>
      tell(onError, new SavesLost(since, isInDoubt)),
    )
  }
  static open(volume: string, options: TabOptions, run: Run<System>): Promise<Tab> {
    return Tab.openIn(browserOfPage(options), volume, options, run)
  }
  static async openIn<S extends TabSystem>(
    browser: TabBrowser<S>,
    volume: string,
    options: TabOptions,
    run: Run<S>,
  ): Promise<Tab<S>> {
    let tab: Tab<S> | undefined
    // The browser may end the connection before there is a tab that could hear of it.
    let isLost = false
    const onLost = (): void => {
      isLost = true
      void tab?.lookAgain()
    }
    const found = await patiently(() => findVolume(browser, volume, onLost))
    tab = new Tab(volume, found, options, browser, run)
    const loss = tab.losses.take()
    if (loss !== "") tab.story.push(`the page was loaded again${loss}`)
    tab.getInLine()
    if (isLost) void tab.lookAgain()
    return tab
  }

  private become(state: TabState): void {
    this.state = state
    this.tellChange()
  }
  private tellChange(): void {
    for (const tell of this.changed) tell()
    this.changed.clear()
  }
  /** Settled at the next change of this tab's state or story. */
  change(): Promise<void> {
    return new Promise((resolve) => this.changed.add(resolve))
  }
  async until(...states: readonly TabState[]): Promise<TabState> {
    while (!states.includes(this.state)) await this.change()
    return this.state
  }
  /** Nothing can start here any more. */
  private get isDone(): boolean {
    return this.state === TabState.CLEARED || this.state === TabState.CLOSED
  }

  // The disk Worker

  private getInLine(): void {
    this.endDisk()
    this.become(TabState.FOLLOWING)
    const line = { ...this.record, volume: this.volume }
    const disk = new DiskLink(this.browser, line, this.failures, (news) => this.hear(disk, news))
    this.disk = disk
  }
  private endDisk(): void {
    this.disk?.end()
    this.disk = undefined
  }
  private hear(disk: DiskLink, news: FromDisk): void {
    if (news.news === DiskNews.MINE) void this.lead(disk, news)
    else if (news.news === DiskNews.CLEARED) void this.cleared()
    else if (news.news === DiskNews.FAILED) this.lostDisk(news.error)
    else if (news.news === DiskNews.UNSAVED) this.hearUnsaved(news.refusal)
    else if (news.news === DiskNews.SAVES) this.hearUnsaved(undefined)
    else if (news.news === DiskNews.IN_DOUBT) this.view.hasFound(news.lost)
  }
  /** What becomes of the file while a system runs, the disk Worker says through one word of the store. */
  private async watchFile(system: S): Promise<void> {
    const { w } = system.files
    // What happened to the site's data before this, nobody has told its disk Worker.
    const stopDoubting = doubtUntilOld(w, this.record)
    for (let seen: FileState = FileState.OPEN; this.system === system;) {
      await changeOrLook(w, Head.FILE_STATE, seen, LOOK_MS)
      const now = fileState(w)
      if (now === seen || this.system !== system) continue
      seen = now
      if (ON_ITS_WAY.includes(now)) continue
      if (now === FileState.CLOSED) this.isAway()
      else if (now === FileState.OPEN) this.resume()
      else if (now === FileState.CHANGED) void this.startOver()
      else if (now === FileState.CLEARED) void this.cleared()
      else
        this.startAgain(
          "the device fails, so this tab can't save any more and its programs have ended",
        )
    }
    stopDoubting()
  }

  // Leading

  private async lead(disk: DiskLink, { lockAt, openAt }: FromDisk): Promise<void> {
    this.become(TabState.STARTING)
    this.times = { lock: lockAt, open: openAt }
    // Two systems at once would need twice the memory.
    await this.ending
    if (this.disk !== disk) return
    try {
      const system = await this.start(disk)
      if (!system) return
      this.system = system
      this.losses.begin(system.files)
      void this.watchFile(system)
    } catch (error) {
      if (this.disk === disk) this.startAgain(`the start failed: ${String(error)}`)
      return
    }
    this.failures = 0
    this.resume()
  }
  /** Answers nothing if the site was cleared, the page hidden or the tab closed meanwhile. Then what has started has ended. */
  private async start(disk: DiskLink): Promise<S | undefined> {
    const over = Promise.withResolvers<void>()
    try {
      const system = await this.browser.boot({
        ...this.options,
        startLimit: { failures: this.failures, limitMs: this.browser.startLimitMs },
        volume: `${this.volume}/${this.id}-${++this.mounts}`,
        startDisk: async (setup) => {
          // Before this it only loads programs. If it is given up by then, the mount fails, and nobody has to wait for it.
          this.ending = Promise.all([this.ending, over.promise])
          return this.mount(disk, setup)
        },
      })
      this.times.booted = Date.now()
      if (this.disk === disk) return system
      await system.stop()
    } finally {
      over.resolve()
    }
  }
  private async mount(disk: DiskLink, setup: DiskSetup): Promise<Worker> {
    const { worker, mountMs, lost } = await disk.mount(setup)
    this.times.mounted = Date.now()
    this.times.mountMs = mountMs
    this.losses.mounted()
    this.view.hasFound(lost)
    return worker
  }
  private resume(): void {
    this.view.lead((script) => this.run(this.system!, script))
    this.become(TabState.LEADING)
    this.tellIfOver()
    // The page may have been hidden while this tab started or came back.
    this.adjust()
  }

  /** Another tab has written while this one was away. What this one had in memory is older, so its programs end. */
  private async startOver(): Promise<void> {
    const { system, disk } = this
    this.tellEnd(
      "another tab went on with these files, or the last save got there only in part, so the programs of this tab have ended",
    )
    // From here on whoever hides the page gives this start up like any other. Until the old system has ended, seconds can pass.
    this.become(TabState.STARTING)
    const ended = this.endSystem()
    if (!this.isSeen) this.stepBack()
    await ended
    if (this.disk !== disk) return
    if (system?.isCutShort)
      return this.startAgain(
        "a Worker stood still in the middle of a change, so the disk Worker starts anew too",
      )
    await this.lead(disk!, { news: DiskNews.MINE, lockAt: Date.now(), openAt: Date.now() })
  }
  private lostDisk(error = "no reason"): void {
    this.startAgain(
      this.system
        ? `this tab can't save any more, so its programs have ended (${error})`
        : `the disk Worker failed: ${error}`,
    )
  }
  /** Give up what this tab has, and get in line. It follows whoever leads next, which may be itself. */
  private startAgain(why: string): void {
    if (this.isDone) return
    this.tellEnd(why)
    this.endDisk()
    void this.endSystem()
    this.failures++
    this.become(TabState.FOLLOWING)
    this.adjust()
    if (this.state === TabState.FOLLOWING) void this.tryLater(pauseAfter(this.failures))
  }
  /** Whatever is wrong with the disk may be over in a moment, and nobody opens a tab again that is still there. */
  private async tryLater(pause: number): Promise<void> {
    if (pause > 0) await new Promise<void>((resolve) => void lookLater(resolve, pause))
    // Meanwhile it may have been hidden, and got in line when it was seen again.
    if (this.state === TabState.FOLLOWING && !this.disk) this.getInLine()
  }
  private endSystem(): Promise<unknown> {
    const { system } = this
    if (!system) return this.ending
    this.system = undefined
    this.view.lead(undefined)
    // The disk Worker is this tab's and outlives the system.
    const stopped = system
      .stop()
      .catch((error: unknown) => console.error(error))
      .then(() => this.tellLate(this.losses.ended(this.isSeen)))
    this.ending = Promise.all([this.ending, stopped])
    return this.ending
  }

  // What is not saved

  private hearUnsaved(refusal: number | undefined): void {
    this.losses.hear(refusal)
    if (!this.hasFailed) return
    this.tellIfOver()
    this.adjust()
  }
  /** Its store can't save anything any more. */
  private get hasFailed(): boolean {
    return this.system !== undefined && isOver(this.system.files.w)
  }
  /** The programs go on without a disk, because the person may still want what they have. */
  private tellIfOver(): void {
    if (this.hasFailed)
      this.say(
        "nothing in this tab is saved any more, because the disk failed. Its programs can still read what they have, so copy out what you need and load the page again",
      )
  }
  /** Say why the programs end, and what goes with this tab's memory. */
  private tellEnd(why: string): void {
    const loss = this.losses.end(this.isSeen)
    this.say(why + loss, loss !== "")
  }
  private tellLate(loss: string): void {
    if (loss !== "") this.say(`a program was still at work when it was ended${loss}`, true)
  }
  /** A start that fails again and again has only one thing to say, but each loss is a new one. */
  private say(what: string, isNew = false): void {
    if (isNew || this.story.at(-1) !== what) this.story.push(what)
    this.tellChange()
  }

  // What the browser says

  /** The page is hidden, or visible again. */
  setHidden(isHidden: boolean): void {
    if (this.closing) return
    this.isSeen = !isHidden
    if (this.isSeen) {
      this.isLeft = false
      this.losses.seen()
    }
    this.adjust()
  }
  private goAway(): void {
    this.isSeen = false
    this.isLeft = true
    this.adjust()
  }
  /**
   * The page is left, for good or into the browser's history. The disk Worker has to come back from its sleep: Chromium gives a
   * Worker that does not two seconds before it ends it, and until then no tab gets the volume. It also saves what is not saved
   * yet. WebKit ends the Worker together with the page, so the page stays until that is done. It must not sleep, so it looks.
   * It does not ask for a sync: that would write this tab's mark, and the programs of a tab that comes back would end although
   * this one only looked. Returns false if something is not saved: the disk did not take it or took too long, a program has
   * changed it since the last commit began, or it went with a system that has ended since somebody looked last. Nobody hears of a
   * change that comes after the answer if the page ends then.
   */
  leave(): boolean {
    const w = this.system?.files.w
    this.goAway()
    // A page that the browser keeps would keep the file from all other tabs.
    if (w && !this.waitForLastSave(w))
      this.startAgain("the disk was too slow when this page was left, so its programs have ended")
    // Also without a system: its programs may still be ending, or it has lost something that nobody has heard of.
    this.tellLate(this.losses.late(false))
    return this.losses.left()
  }
  /** False if the disk Worker still saves after all this time. */
  private waitForLastSave(w: Int32Array): boolean {
    const end = performance.now() + LAST_COMMIT_MS
    const isSaving = (): boolean => fileState(w) === FileState.OPEN
    while (isSaving() && performance.now() < end);
    return !isSaving()
  }
  /** One step towards what the page's visibility asks for. The disk Worker's answer to it calls this again. */
  private adjust(): void {
    const { state, isSeen, keepsFile } = this
    if (state === TabState.LEADING && !keepsFile) this.giveUpFile()
    else if (state === TabState.STARTING && !keepsFile) this.stepBack()
    // A tab that nobody sees should not take over.
    else if (state === TabState.FOLLOWING && !isSeen) this.stepBack()
    else if (state === TabState.RETURNING && !isSeen) this.leaveLine()
    else if (state === TabState.AWAY && isSeen) this.comeBack()
  }
  /** A tab that can be stopped at any moment must not have it, and one that can't save any more has no use for it. */
  private get keepsFile(): boolean {
    if (this.isSeen) return true
    return this.options.keepsWhenHidden === true && !this.isLeft && !this.hasFailed
  }
  private giveUpFile(): void {
    this.view.lead(undefined)
    letGo(this.system!.files.w)
  }
  /** It has no programs yet. If the browser stops the page, neither the lock nor the file stays here. */
  private stepBack(): void {
    this.endDisk()
    this.become(TabState.AWAY)
  }
  private leaveLine(): void {
    // It may have the lock already and be opening the file. Then it gives both back.
    letGo(this.system!.files.w)
    this.become(TabState.AWAY)
  }
  private isAway(): void {
    this.become(TabState.AWAY)
    this.adjust()
  }
  private comeBack(): void {
    if (!this.disk) return this.getInLine()
    this.become(TabState.RETURNING)
    takeBack(this.system!.files.w)
  }

  /**
   * The browser has closed the records. Either everything is gone, or its storage process was started again. The disk Worker is
   * told at once: Firefox does not finish a clear before it has come back from its sleep and heard that its file is closed.
   */
  private async lookAgain(): Promise<void> {
    if (this.system) doubtFile(this.system.files.w)
    const isFound = await patiently(() => this.findAgain(), { limitMs: Infinity })
    if (!isFound) await this.cleared()
  }
  /** Whether the volume still has this tab's file. Nobody asks any more once the tab is closed. */
  private async findAgain(): Promise<boolean> {
    if (this.isDone) return true
    if (!(await this.browser.hasRecords())) return false
    const records = await this.browser.openRecords(() => void this.lookAgain())
    this.records.close()
    this.records = records
    // Closing the tab has closed only the ones before.
    if (this.isDone) records.close()
    return this.isDone || (await this.hasRecord())
  }
  /** Fails after a sign of a clear, until `findAgain` has opened the records again. */
  private async hasRecord(): Promise<boolean> {
    return (await this.records.find(this.volume))?.file === this.record.file
  }
  /**
   * Chromium's developer tools can delete the files alone. Then no event comes, and the open file goes on taking writes. So
   * look the file up by its name now and then while something is saved. Only while the record is there, and in the same storage as
   * before: after a clear of everything, some versions of Chromium delete a new tab's files at such a look, or refuse all of them.
   */
  private async checkFile(): Promise<void> {
    const commits = this.system?.files.w[Head.COMMITS]
    if (this.state !== TabState.LEADING || commits === this.checkedAt) return
    if (!(await this.hasRecord())) return
    this.checkedAt = commits
    const root = await this.browser.root()
    if (
      !(await this.root.isSameEntry(root)) ||
      (await hasFile(root, this.record.file)) ||
      this.state !== TabState.LEADING
    )
      return
    await this.records.forget(this.volume, this.record)
    await this.cleared()
  }
  /** Let go of the old file before a new tab writes. Nothing is saved: the file does not belong to the site any more. */
  private async cleared(): Promise<void> {
    if (this.isDone) return
    clearInterval(this.checks)
    this.endDisk()
    this.say(`the site's data was cleared${this.losses.endCleared()}. Reload to start anew`)
    this.become(TabState.CLEARED)
    await this.endSystem()
  }

  /** Save and let go. False if something is not saved, as `leave` says it, whoever asks and how often. */
  close(): Promise<boolean> {
    return (this.closing ??= this.saveAndEnd())
  }
  private async saveAndEnd(): Promise<boolean> {
    clearInterval(this.checks)
    if (this.state === TabState.LEADING) {
      this.goAway()
      await this.until(TabState.AWAY, TabState.CLOSED, TabState.CLEARED)
    }
    this.endDisk()
    this.become(TabState.CLOSED)
    await this.endSystem()
    this.view.close()
    this.records.close()
    // Not before: until the system has ended, a program can change something that nobody saves any more.
    return this.losses.close()
  }

  /** Run a command wherever the programs are. */
  async sh(script: string): Promise<unknown> {
    if (this.state !== TabState.LEADING) await this.view.seen()
    // It may have become the leader itself meanwhile.
    if (this.system && this.state === TabState.LEADING) return this.run(this.system, script)
    return this.view.run(script)
  }
}
