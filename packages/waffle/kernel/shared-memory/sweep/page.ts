import { Errno, VfsErrnoError } from "../../../vfs/errno.ts"
import { Answer, BrokenTable, type RustCore } from "../../core.ts"
import type { TableOwner } from "../../core/host/table-owner.ts"
import { failureOf } from "../../core/store-errors.ts"
import { G } from "../../tables/layout.ts"
import { changeOrLook } from "../../events/page-waits.ts"
import { FailedParts } from "./failed.ts"
import { type Homes, PartKeeper } from "./keeper.ts"
import { askDisk } from "./needs.ts"
import { PartRows } from "../../tables/part-rows.ts"
import { drive } from "./steps.ts"

/** WebKit loses some wake-ups, and a Worker may end between two steps of its own sweep. So the page also looks by itself. */
const LOOK_MS = 250

interface PageSide {
  readonly kernel: Pick<TableOwner, "words" | "at">
  /** Nothing for a moment, while the page itself has the lock. */
  readonly page: { readonly ready: RustCore | undefined }
  /** The page's own buffers. */
  readonly homes: Homes
  /** Hears what no call can answer with. */
  failed(error: unknown): void
  readonly lookMs?: number
}

/**
 * Lets parts go that nobody maps any more: those of a Worker that was ended, those that a sleeping thread kept until now, and those
 * whose Worker did not get through its own sweep. It rests while no file is mapped.
 */
export class PageSweep {
  private readonly rows: PartRows
  private readonly keeper: PartKeeper<bigint>
  private readonly words: Int32Array
  private readonly homes: Homes
  private readonly failed: (error: unknown) => void
  private readonly lookMs: number
  private readonly failures: FailedParts
  /** Parts whose buffer the page takes back from the Workers right now. */
  private readonly leaving = new Set<number>()
  private isWatching = false
  private isWanted = false
  private isStopped = false

  constructor({ kernel, page, homes, failed, lookMs = LOOK_MS }: PageSide) {
    this.words = kernel.words
    this.homes = homes
    this.failed = failed
    this.lookMs = lookMs
    this.rows = new PartRows(kernel.words.buffer, kernel.at)
    this.failures = new FailedParts(this.rows)
    this.keeper = new PartKeeper({
      core: () => page.ready,
      rows: this.rows,
      homes,
      needs: askDisk,
      isDisk: false,
      givesTurns: true,
      onLost: (part, pages) =>
        failed(
          new VfsErrnoError(Errno.EIO, `${pages} pages of mapped part ${part} went with the disk`),
        ),
    })
  }

  /** There is a part now, a Worker was buried, or the disk is gone. */
  wake(): void {
    if (this.isStopped) return
    this.isWanted = true
    if (this.isWatching) return void Atomics.notify(this.words, G.OverWake)
    void this.watch()
  }

  /** The Workers end too, and the buffers go with the system. */
  stop(): void {
    this.isStopped = true
    Atomics.notify(this.words, G.OverWake)
  }

  private async watch(): Promise<void> {
    this.isWatching = true
    while (!this.isStopped && (this.isWanted || this.rows.hasAny)) {
      this.isWanted = false
      // Before the look, so that whatever changes after it ends the wait.
      const seen = Atomics.load(this.words, G.OverWake)
      await this.sweep().catch((error: unknown) => this.hear(error))
      if (this.isStopped || this.isWanted) continue
      await changeOrLook(this.words, G.OverWake, seen, this.lookMs)
    }
    this.isWatching = false
  }

  /** Broken tables end the system, which has told the app already. */
  private hear(error: unknown): void {
    if (error instanceof BrokenTable) this.isStopped = true
    else this.failed(error)
  }

  private async sweep(): Promise<void> {
    const parts = this.rows.unmapped()
    // First, because a save of another part can take long, and these only hold memory that nobody uses.
    for (const part of parts) if (this.rows.isLeaving(part)) this.takeBack(part)
    for (const part of parts) {
      if (this.isStopped) return
      if (this.failures.isInTurn(part)) await this.retire(part)
    }
  }

  private async retire(part: number): Promise<void> {
    const errno = await drive(this.keeper.retire(part), {
      request: (id) => this.homes.request(id),
      isOver: () => this.isStopped,
    })
    if (errno === undefined || errno === Answer.DONE) return this.failures.forget(part)
    this.failures.note(part)
    const [code, words] = failureOf(-errno)
    this.failed(new VfsErrnoError(code, `could not save mapped part ${part}: ${words}`))
  }

  /** The Worker that has let it go may have ended before it could say so. A request is answered once all before it are through. */
  private takeBack(part: number): void {
    if (this.leaving.has(part)) return
    this.leaving.add(part)
    this.homes.leaving(part)
    void this.homes.request(part).finally(() => this.leaving.delete(part))
  }
}
