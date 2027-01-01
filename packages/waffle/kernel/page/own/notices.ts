/** The words of the shared tables that the page looks after. The tables are the truth, and a changed word only says "look again". */
import { lookLater } from "../../events/page-waits.ts"
import { waitOnPage } from "../../tables/page-wait.ts"
import { tell } from "./callbacks.ts"

const FIRST_LOOK_MS = 4
const LAST_LOOK_MS = 250
const LOOK_GROWTH = 4

interface Watch {
  readonly at: number
  readonly look: () => void
}

export class Notices {
  private readonly watches = new Set<Watch>()
  private lookMs = FIRST_LOOK_MS
  private stopTimer = (): void => {}
  private isStopped = false

  constructor(private readonly words: Int32Array) {}

  /**
   * Calls `look` soon, and again whenever somebody has changed the word `at`. Many changes at once may be one call. One that
   * throws is called again all the same, and so are the others. Answers how to end it.
   */
  watch(at: number, look: () => void): () => void {
    const watch = { at, look }
    this.watches.add(watch)
    queueMicrotask(() => this.listen(watch))
    if (this.watches.size === 1) this.lookLater()
    return () => this.leave(watch)
  }
  private leave(watch: Watch): void {
    this.watches.delete(watch)
    // Its wait would keep what `look` holds until the word changes.
    Atomics.notify(this.words, watch.at)
    if (this.watches.size === 0) this.stopTimer()
  }
  /** Something was there, so more may follow. */
  sooner(): void {
    if (this.lookMs === FIRST_LOOK_MS || this.isStopped) return
    this.lookMs = FIRST_LOOK_MS
    this.lookLater()
  }
  stop(): void {
    this.isStopped = true
    this.stopTimer()
    for (const watch of Array.from(this.watches)) this.leave(watch)
  }

  private listen(watch: Watch): void {
    if (!this.watches.has(watch)) return
    const seen = Atomics.load(this.words, watch.at)
    tell(watch.look)
    // It may have ended this watch. Nobody would wake the wait then, and it would keep the shared memory.
    if (!this.watches.has(watch)) return
    const waiting = waitOnPage(this.words, watch.at, seen)
    if (waiting.async) void waiting.value.then(() => this.listen(watch))
    else queueMicrotask(() => this.listen(watch))
  }
  /** WebKit loses some wake-ups, so the page also looks by itself, less and less often. One timer does it for all words. */
  private lookLater(): void {
    if (this.isStopped) return
    // The look before may have asked for one already.
    this.stopTimer()
    this.stopTimer = lookLater(() => {
      this.lookMs = Math.min(LAST_LOOK_MS, this.lookMs * LOOK_GROWTH)
      for (const { look } of Array.from(this.watches)) tell(look)
      if (this.watches.size > 0) this.lookLater()
    }, this.lookMs)
  }
}
