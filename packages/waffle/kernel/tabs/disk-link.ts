import type { DiskSetup } from "../page/disk-worker.ts"
import { DiskNews, type FromDisk, type LineUp, type ToDisk } from "./news.ts"

/**
 * So long a disk Worker may take before it is there. That is loading its script, over a slow line too. It is counted in short
 * looks, because time also passes while the browser has stopped the page.
 */
const START_LIMIT_MS = 20_000
const LOOKS = 20
/** Each start that fails gives the next one twice as long, up to this many times. A line that is slower than that has to get there too. */
const MOST_DOUBLINGS = 4

/** How the page starts a disk Worker and learns of its end. */
export interface DiskStarter {
  startDisk(): Worker
  /** Another limit than `START_LIMIT_MS`, for a test. */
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
  private isHere = false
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
    this.worker.onmessage = ({ data }: MessageEvent<FromDisk>) => {
      if (data.news === DiskNews.HERE) void this.watch(life)
      else this.hear(data)
    }
    // Its script did not load, or an error came out of it.
    this.worker.onerror = ({ message = "its script did not load" }) => this.fail(message)
    this.tell({ lineUp: { ...line, life } })
    const limitMs = starter.startLimitMs ?? START_LIMIT_MS
    void this.watchStart(limitMs * 2 ** Math.min(failures, MOST_DOUBLINGS))
  }
  /** One that the browser ends before it is there ends without a word, and has no lock yet that would tell. */
  private async watchStart(limitMs: number): Promise<void> {
    for (let look = 0; look < LOOKS; look++) {
      await new Promise((resolve) => setTimeout(resolve, limitMs / LOOKS))
      if (this.isHere || this.isOver) return
    }
    this.fail("it does not start")
  }
  private async watch(life: string): Promise<void> {
    this.isHere = true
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
  /** Answers how long the mount took, and the Worker for the system that runs on it. */
  async mount(setup: DiskSetup): Promise<{ worker: Worker; mountMs: number | undefined }> {
    this.mounted = Promise.withResolvers()
    if (!this.isOver) this.tell({ mount: setup })
    const { mountMs } = await Promise.race([this.mounted.promise, this.ended.promise])
    return { worker: this.worker, mountMs }
  }
  /** The browser gives its locks back, and closes its file. */
  end(): void {
    this.isOver = true
    this.worker.terminate()
    this.ended.reject(new Error("the disk Worker was ended"))
  }
}
