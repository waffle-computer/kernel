/**
 * One tab of a workspace. Whoever has the volume's lock and its open file leads and runs all programs. Every other visible
 * tab has a disk Worker that waits in line for the same lock, and shows what the leader shows. So there is one question,
 * "have I got the file?", and the browser answers it. Messages between tabs only carry the view.
 */
import type { DiskSetup } from "../combined/disk-worker.ts"
import { System, type SystemOptions } from "../combined/page.ts"
import { Head } from "../files/src/shared/layout.ts"
import type { ToDisk } from "./disk-worker.ts"
import { DiskNews, type FromDisk, Order } from "./orders.ts"
import { Records, type VolumeRecord } from "./record.ts"
import { View } from "./view.ts"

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
  private orders = new Int32Array(new SharedArrayBuffer(4))
  private isHidden = false
  private listeners: ((news: FromDisk) => void)[] = []
  private readonly changed = new Set<() => void>()
  private mounts = 0

  private constructor(readonly volume: string, private records: Records, private record: VolumeRecord, private readonly options: SystemOptions) {
    this.view = new View(volume, this.id)
  }
  static async open(volume: string, options: SystemOptions): Promise<Tab> {
    const lost: { tell(): void } = { tell: () => undefined }
    const records = await Records.open(() => lost.tell())
    const tab = new Tab(volume, records, await records.findOrMake(volume), options)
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
    this.orders = new Int32Array(new SharedArrayBuffer(4))
    this.disk = new Worker("/disk-worker.js", { type: "module" })
    this.disk.onmessage = ({ data }: MessageEvent<FromDisk>) => this.hear(data)
    this.disk.onerror = (event) => console.error("disk Worker:", event.message)
    this.tell({ lineUp: { volume: this.volume, file: this.record.file, mayMake: !this.record.made, orders: this.orders.buffer } })
  }
  private tell(message: ToDisk): void {
    this.disk!.postMessage(message)
  }
  /** It sleeps on a word of the store, and looks at its orders whenever it is awake. */
  private order(order: Order): void {
    Atomics.store(this.orders, 0, order)
    const w = this.system?.files.w
    if (!w) return
    Atomics.add(w, Head.DISK_WAKE, 1)
    Atomics.notify(w, Head.DISK_WAKE)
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
    else if (news.news === DiskNews.SUPERSEDED) void this.startOver(news)
    else if (news.news === DiskNews.BACK) this.resume()
    else if (news.news === DiskNews.AWAY) this.isAway()
    else if (news.news === DiskNews.FAILED) this.story.push(`the disk Worker failed: ${news.error}`)
  }

  // Leading

  private async lead({ lockAt, openAt }: FromDisk): Promise<void> {
    this.become(TabState.STARTING)
    this.times = { lock: lockAt, open: openAt }
    const system = await System.boot({ ...this.options, volume: `${this.volume}/${this.id}-${++this.mounts}`, startDisk: (setup) => this.mount(setup) })
    this.times.booted = Date.now()
    this.system = system
    void system.diskLost!.then(() => this.lostDisk(system))
    await this.records.markMade(this.volume, this.record)
    this.record = { ...this.record, made: true }
    this.resume()
  }
  private async mount(setup: DiskSetup): Promise<Worker> {
    const mounted = this.next(DiskNews.MOUNTED, DiskNews.FAILED)
    this.tell({ mount: setup })
    const { error } = await mounted
    if (error !== undefined) throw new Error(error)
    this.times.mounted = Date.now()
    return this.disk!
  }
  private resume(): void {
    this.view.lead((script) => this.system!.call("sh", [script]))
    this.become(TabState.LEADING)
    // The page may have been hidden while it started or came back.
    this.adjust()
  }

  /** Another tab has written while this one was away. What this one had in memory is older, so its programs end. */
  private async startOver(news: FromDisk): Promise<void> {
    this.story.push("another tab went on with these files, so the programs of this tab have ended")
    await this.endSystem()
    await this.lead(news)
  }
  /** The disk Worker ended by itself. Its tab follows whoever leads next, which may be itself. */
  private async lostDisk(system: System): Promise<void> {
    if (this.system !== system) return
    this.story.push("this tab can't save any more, so its programs have ended")
    await this.endSystem()
    this.disk?.terminate()
    this.getInLine()
  }
  private async endSystem(): Promise<void> {
    const { system } = this
    this.system = undefined
    this.view.lead(undefined)
    if (!system) return
    // The disk Worker is this tab's and outlives the system.
    system.disk = undefined
    await system.stop()
  }

  // What the browser says

  /** The page is hidden on a device that may stop it at any moment, or visible again. */
  setHidden(isHidden: boolean): void {
    this.isHidden = isHidden
    this.adjust()
  }
  /** One step towards what the page's visibility asks for. The disk Worker's answer to it calls this again. */
  private adjust(): void {
    if (this.isHidden && this.state === TabState.LEADING) {
      this.view.lead(undefined)
      this.order(Order.AWAY)
    } else if (this.isHidden && this.state === TabState.FOLLOWING) {
      // It has nothing yet. A tab that nobody sees should not take over.
      this.disk?.terminate()
      this.disk = undefined
      this.become(TabState.AWAY)
    } else if (!this.isHidden && this.state === TabState.AWAY) this.comeBack()
  }
  private isAway(): void {
    this.become(TabState.AWAY)
    this.adjust()
  }
  private comeBack(): void {
    if (!this.disk) return this.getInLine()
    this.become(TabState.RETURNING)
    this.tell({ back: true })
  }

  /** The browser has closed the records. Either everything is gone, or its storage process was started again. */
  private async lookAgain(): Promise<void> {
    this.records = await Records.open(() => void this.lookAgain())
    const found = await this.records.find(this.volume)
    if (found?.file !== this.record.file) return this.cleared()
    if (this.state === TabState.LEADING) this.order(Order.REOPEN)
  }
  /** Let go of the old file before a new tab writes. Nothing is saved: the file does not belong to the site any more. */
  private async cleared(): Promise<void> {
    this.order(Order.CLEARED)
    this.disk?.terminate()
    this.disk = undefined
    this.story.push("the site's data was cleared. Reload to start anew")
    await this.endSystem()
    this.become(TabState.CLEARED)
  }

  /** Save and let go. */
  async close(): Promise<void> {
    if (this.system) {
      const ended = this.next(DiskNews.ENDED, DiskNews.FAILED)
      this.order(Order.END)
      await ended
      await this.endSystem()
    }
    this.disk?.terminate()
    this.view.close()
    this.records.close()
    this.become(TabState.CLOSED)
  }

  /** Run a command wherever the programs are. */
  async sh<T>(script: string): Promise<T> {
    if (this.system && this.state === TabState.LEADING) return this.system.call<T>("sh", [script])
    await this.view.seen()
    return this.view.run<T>(script)
  }
}
