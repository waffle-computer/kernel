/**
 * One tab of a workspace. Whoever has the volume's lock and its open file leads and runs all programs. Every other visible
 * tab has a disk Worker that waits in line for the same lock, and shows what the leader shows. So there is one question,
 * "have I got the file?", and the browser answers it. Messages between tabs only carry the view.
 */
import type { DiskSetup } from "../page/disk-messages.ts"
import { System, type SystemOptions } from "../page/system.ts"
import { doubtFile, fileState, letGo, takeBack } from "../../store/disk/disk-hold.ts"
import { FileState, Head } from "../core.ts"
import { DiskNews, type FromDisk, type ToDisk } from "./news.ts"
import { Records, type VolumeRecord } from "./record.ts"
import { View } from "./view.ts"
import { changeOrLook } from "../events/page-waits.ts"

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
const MOST_FAILURES = 3
const MOST_PAUSE_MS = 500
const CHECK_MS = 5000
/** A page that is left waits this long at most for its last commit, which usually takes one flush. */
const LAST_COMMIT_MS = 200
/** WebKit loses some wake-ups of `Atomics.waitAsync`, so look this often without one. */
const LOOK_MS = 100

/** Is there a file of this name, whatever its store has put behind it? */
async function hasFile(root: FileSystemDirectoryHandle, file: string): Promise<boolean> {
  for await (const name of root.keys()) if (name.startsWith(file)) return true
  return false
}

export class Tab {
  readonly id = crypto.randomUUID()
  state: TabState = TabState.FOLLOWING
  times: Times = {}
  /** What happened to this tab's programs, for the person who comes back to it. */
  readonly story: string[] = []
  system: System | undefined
  readonly view: View
  private disk: Worker | undefined
  /** The page may be stopped at any moment, so it must not have the volume. */
  private isHidden = false
  /** Somebody may be looking. A tab that nobody sees does not take over. */
  private isSeen = true
  private isCleared = false
  /** The number of commits when the file was last looked up. */
  private checkedAt: number | undefined
  /** A look that fails says nothing. */
  private readonly checks = setInterval(
    () => void this.checkFile().catch(() => undefined),
    CHECK_MS,
  )
  /** Disk Workers that failed one after the other. */
  private failures = 0
  private listeners: ((news: FromDisk) => void)[] = []
  private readonly changed = new Set<() => void>()
  private mounts = 0

  private constructor(
    readonly volume: string,
    private records: Records,
    private readonly record: VolumeRecord,
    private readonly root: FileSystemDirectoryHandle,
    private readonly options: TabOptions,
  ) {
    this.view = new View(volume, this.id)
  }
  static async open(volume: string, options: TabOptions): Promise<Tab> {
    const lost: { tell(): void } = { tell: () => undefined }
    const records = await Records.open(() => lost.tell())
    const tab = new Tab(
      volume,
      records,
      await records.findOrMake(volume),
      await navigator.storage.getDirectory(),
      options,
    )
    lost.tell = () => void tab.lookAgain()
    tab.getInLine()
    return tab
  }

  private become(state: TabState): void {
    this.state = state
    for (const tell of this.changed) tell()
  }
  async until(...states: readonly TabState[]): Promise<TabState> {
    while (!states.includes(this.state)) {
      await new Promise<void>((resolve) => this.changed.add(resolve))
      this.changed.clear()
    }
    return this.state
  }

  // The disk Worker

  private getInLine(): void {
    this.become(TabState.FOLLOWING)
    this.disk = new Worker("/disk-worker.js", { type: "module" })
    this.disk.onmessage = ({ data }: MessageEvent<FromDisk>) => this.hear(data)
    this.disk.onerror = (event) => console.error("disk Worker:", event.message)
    this.tell({ lineUp: { volume: this.volume, file: this.record.file } })
  }
  private tell(message: ToDisk): void {
    this.disk!.postMessage(message)
  }
  private next(...wanted: readonly DiskNews[]): Promise<FromDisk> {
    return new Promise((resolve) => {
      const listener = (news: FromDisk): void => {
        if (!wanted.includes(news.news)) return
        this.listeners = this.listeners.filter((other) => other !== listener)
        resolve(news)
      }
      this.listeners.push(listener)
    })
  }
  private hear(news: FromDisk): void {
    for (const listener of this.listeners.slice()) listener(news)
    if (news.news === DiskNews.MINE) void this.lead(news)
    else if (news.news === DiskNews.CLEARED) void this.cleared()
    else if (news.news === DiskNews.FAILED)
      void this.startAgain(`the disk Worker failed: ${news.error}`)
  }
  /** What becomes of the file while a system runs, the disk Worker says through one word of the store. */
  private async watchFile(system: System): Promise<void> {
    const { w } = system.files
    for (let seen: FileState = FileState.OPEN; this.system === system;) {
      await changeOrLook(w, Head.FILE_STATE, seen, LOOK_MS)
      const now = fileState(w)
      if (now === seen || this.system !== system) continue
      seen = now
      if (now === FileState.CLOSING) continue
      if (now === FileState.CLOSED) this.isAway()
      else if (now === FileState.OPEN) this.resume()
      else if (now === FileState.CHANGED) void this.startOver()
      else if (now === FileState.CLEARED) void this.cleared()
      else
        void this.startAgain(
          "the device fails, so this tab can't save any more and its programs have ended",
        )
    }
  }

  // Leading

  private async lead({ lockAt, openAt }: FromDisk): Promise<void> {
    this.become(TabState.STARTING)
    this.times = { lock: lockAt, open: openAt }
    const { disk } = this
    try {
      const system = await System.boot({
        ...this.options,
        volume: `${this.volume}/${this.id}-${++this.mounts}`,
        startDisk: (setup) => this.mount(setup),
      })
      this.times.booted = Date.now()
      // The site may have been cleared meanwhile.
      if (this.disk !== disk) return void (await system.stop())
      this.system = system
      void this.watchFile(system)
      void system.diskLost!.then(() => this.lostDisk(system))
    } catch (error) {
      if (this.disk === disk) await this.startAgain(`the start failed: ${String(error)}`)
      return
    }
    this.failures = 0
    this.resume()
  }
  private async mount(setup: DiskSetup): Promise<Worker> {
    const mounted = this.next(DiskNews.MOUNTED, DiskNews.FAILED)
    this.tell({ mount: setup })
    const { error, mountMs } = await mounted
    if (error !== undefined) throw new Error(error)
    this.times.mounted = Date.now()
    this.times.mountMs = mountMs
    return this.disk!
  }
  private resume(): void {
    this.view.lead((script) => this.system!.call("sh", [script]))
    this.become(TabState.LEADING)
    // The page may have been hidden while this tab started or came back.
    this.adjust()
  }

  /** Another tab has written while this one was away. What this one had in memory is older, so its programs end. */
  private async startOver(): Promise<void> {
    this.story.push("another tab went on with these files, so the programs of this tab have ended")
    const { system } = this
    await this.endSystem()
    if (system?.isCutShort)
      return this.startAgain(
        "a Worker stood still in the middle of a change, so the disk Worker starts anew too",
      )
    await this.lead({ news: DiskNews.MINE, lockAt: Date.now(), openAt: Date.now() })
  }
  /** The disk Worker ended by itself. */
  private async lostDisk(system: System): Promise<void> {
    if (this.system === system)
      await this.startAgain("this tab can't save any more, so its programs have ended")
  }
  /** Give up what this tab has, and get in line. It follows whoever leads next, which may be itself. */
  private async startAgain(why: string): Promise<void> {
    this.story.push(why)
    this.disk?.terminate()
    this.disk = undefined
    await this.endSystem()
    if (this.isCleared || this.state === TabState.CLOSED) return
    if (++this.failures > MOST_FAILURES) return this.become(TabState.CLOSED)
    this.getInLine()
  }
  private async endSystem(): Promise<void> {
    const { system } = this
    this.system = undefined
    this.view.lead(undefined)
    // The disk Worker is this tab's and outlives the system.
    await system?.stop()
  }

  // What the browser says

  /** The page is hidden, or visible again. */
  setHidden(isHidden: boolean): void {
    this.isHidden = isHidden && !this.options.keepsWhenHidden
    this.isSeen = !isHidden
    this.adjust()
  }
  /**
   * The page is left, for good or into the browser's history. The disk Worker has to come back from its sleep: Chromium gives a
   * Worker that does not two seconds before it ends it, and until then no tab gets the volume. It also saves what is not saved
   * yet. WebKit ends the Worker together with the page, so the page stays until that is done. It must not sleep, so it looks.
   * It does not ask for a sync: that would write this tab's mark, and the programs of a tab that comes back would end although
   * this one only looked. Returns false if the disk took too long.
   */
  leave(): boolean {
    const w = this.state === TabState.LEADING ? this.system?.files.w : undefined
    this.isHidden = true
    this.isSeen = false
    this.adjust()
    const end = performance.now() + LAST_COMMIT_MS
    const isOver = (): boolean => !w || fileState(w) !== FileState.OPEN
    while (!isOver() && performance.now() < end);
    return isOver()
  }
  /** One step towards what the page's visibility asks for. The disk Worker's answer to it calls this again. */
  private adjust(): void {
    if (this.isHidden && this.state === TabState.LEADING) {
      this.view.lead(undefined)
      letGo(this.system!.files.w)
    } else if (!this.isSeen && this.state === TabState.FOLLOWING) {
      // It has nothing yet. A tab that nobody sees should not take over.
      this.disk?.terminate()
      this.disk = undefined
      this.become(TabState.AWAY)
    } else if (!this.isSeen && this.state === TabState.RETURNING) {
      this.tell({ withdraw: true })
      this.become(TabState.AWAY)
    } else if (this.isSeen && this.state === TabState.AWAY) this.comeBack()
  }
  private isAway(): void {
    this.become(TabState.AWAY)
    this.adjust()
  }
  private comeBack(): void {
    if (!this.disk) return this.getInLine()
    this.become(TabState.RETURNING)
    // One of them reaches it: it sleeps, or it has left the line and reads messages.
    takeBack(this.system!.files.w)
    this.tell({ back: true })
  }

  /**
   * The browser has closed the records. Either everything is gone, or its storage process was started again. The disk Worker is
   * told at once: Firefox does not finish a clear before it has come back from its sleep and heard that its file is closed.
   */
  private async lookAgain(): Promise<void> {
    if (this.system) doubtFile(this.system.files.w)
    const found = await this.findAgain()
    if (found?.file !== this.record.file) await this.cleared()
  }
  /** While a clear or a restart is still going on, a new connection can fail as well. */
  private async findAgain(): Promise<VolumeRecord | undefined> {
    for (let pause = 5; ; pause = Math.min(pause * 2, MOST_PAUSE_MS)) {
      try {
        this.records = await Records.open(() => void this.lookAgain())
        return await this.records.find(this.volume)
      } catch {
        await new Promise((r) => setTimeout(r, pause))
      }
    }
  }
  /**
   * Chromium's developer tools can delete the files alone. Then no event comes, and the open file goes on taking writes. So
   * look the file up by its name now and then while something is saved. Only in the same storage as before: after a clear
   * of everything, some versions of Chromium delete a new tab's files at such a look.
   */
  private async checkFile(): Promise<void> {
    const commits = this.system?.files.w[Head.COMMITS]
    if (this.state !== TabState.LEADING || commits === this.checkedAt) return
    this.checkedAt = commits
    const root = await navigator.storage.getDirectory()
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
    if (this.isCleared) return
    this.isCleared = true
    clearInterval(this.checks)
    this.disk?.terminate()
    this.disk = undefined
    this.story.push("the site's data was cleared. Reload to start anew")
    await this.endSystem()
    this.become(TabState.CLEARED)
  }

  /** Save and let go. */
  async close(): Promise<void> {
    clearInterval(this.checks)
    if (this.state === TabState.LEADING) {
      this.setHidden(true)
      if (this.options.keepsWhenHidden) letGo(this.system!.files.w)
      await this.until(TabState.AWAY, TabState.CLOSED, TabState.CLEARED)
    }
    await this.endSystem()
    this.disk?.terminate()
    this.view.close()
    this.records.close()
    this.become(TabState.CLOSED)
  }

  /** Run a command wherever the programs are. */
  async sh<T>(script: string): Promise<T> {
    if (this.state !== TabState.LEADING) await this.view.seen()
    // It may have become the leader itself meanwhile.
    if (this.system && this.state === TabState.LEADING) return this.system.call<T>("sh", [script])
    return this.view.run<T>(script)
  }
}
