import type { FromDisk as BufferNews } from "../shared-memory/delivery/disk.ts"
import type { DiskSetup } from "../page/disk-messages.ts"
import { DiskNews, type FromDisk, type LineUp, type ToDisk } from "./news.ts"
import { TookTooLong, within } from "../page/start-limit.ts"

/** How the page starts a disk Worker and learns of its end. */
export interface DiskStarter {
  startDisk(): Worker
  /** See `StartLimit.limitMs`. */
  readonly startLimitMs?: number
  /** Settled when the disk Worker with this `LineUp.life` is gone, however that happened. It has said `HERE` before. */
  whenGone(life: string): Promise<void>
}

/**
 * The page's side of one disk Worker, from its start to its end. Whoever waits for it is answered when it ends, and nobody
 * hears of it afterwards. So a start that was given up can't go on with the disk Worker of the next one.
 */
export class DiskLink {
  private readonly worker: Worker
  private readonly ended = Promise.withResolvers<never>()
  private mounted = Promise.withResolvers<FromDisk>()
  private readonly here = Promise.withResolvers<void>()
  private isOver = false

  /** `failures`: how many starts have failed just before this one. */
  constructor(
    private readonly starter: DiskStarter,
    line: Omit<LineUp, "life">,
    failures: number,
    private readonly onNews: (news: FromDisk) => void,
  ) {
    const life = crypto.randomUUID()
    // Nobody may be waiting when it ends.
    this.ended.promise.catch(() => undefined)
    this.worker = starter.startDisk()
    this.worker.onmessage = ({ data }: MessageEvent<FromDisk | BufferNews>) => {
      if ("bufferNews" in data) return
      if (data.news === DiskNews.HERE) void this.watch(life)
      else this.hear(data)
    }
    // Its script did not load, or an error came out of it.
    this.worker.onerror = ({ message = "its script did not load" }) => this.fail(message)
    this.tell({ lineUp: { ...line, life } })
    void this.watchStart(failures)
  }
  /** One that the browser ends before it is there ends without a word, and has no lock yet that would tell. */
  private async watchStart(failures: number): Promise<void> {
    const { startLimitMs: limitMs } = this.starter
    try {
      await within(Promise.race([this.here.promise, this.ended.promise]), "it", {
        failures,
        limitMs,
      })
    } catch (error) {
      if (error instanceof TookTooLong) this.fail(error.message)
    }
  }
  private async watch(life: string): Promise<void> {
    this.here.resolve()
    await this.starter.whenGone(life)
    this.fail("it has ended")
  }
  private fail(error: string): void {
    this.hear({ news: DiskNews.FAILED, error })
  }
  private hear(news: FromDisk): void {
    if (this.isOver) return
    if (news.news === DiskNews.MOUNTED) this.mounted.resolve(news)
    this.onNews(news)
  }

  tell(message: ToDisk): void {
    this.worker.postMessage(message)
  }
  /** Answers how the mount went, and the Worker for the system that runs on it. */
  async mount(
    setup: DiskSetup,
  ): Promise<Pick<FromDisk, "lost"> & { worker: Worker; mountMs: number | undefined }> {
    this.mounted = Promise.withResolvers()
    if (!this.isOver) this.tell({ mount: setup })
    const { mountMs, lost } = await Promise.race([this.mounted.promise, this.ended.promise])
    return { worker: this.worker, mountMs, lost }
  }
  /** The browser gives its locks back, and closes its file. */
  end(): void {
    this.isOver = true
    this.worker.terminate()
    this.ended.reject(new Error("the disk Worker was ended"))
  }
}
