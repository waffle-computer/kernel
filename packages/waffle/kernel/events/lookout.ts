/** WebKit loses some wake-ups of `Atomics.waitAsync`, so the page also looks by itself, less and less often. */
import { BrokenTable } from "../core.ts"
import { waitOnPage } from "../tables/page-wait.ts"
import { lookLater } from "./page-waits.ts"

const FIRST_LOOK_MS = 4
const LAST_LOOK_MS = 250
const LOOK_GROWTH = 4

/** Looks at the shared tables whenever a word there changes. */
export class Lookout {
  private stopLook = (): void => {}
  private lookMs = FIRST_LOOK_MS
  private isStopped = false
  /** `onTimer` does what is only needed now and then. */
  constructor(
    private readonly words: Int32Array,
    private readonly word: number,
    private readonly look: () => void,
    private readonly onTimer: () => void = () => {},
  ) {
    // Not at once, so that whoever makes it has it by then.
    queueMicrotask(() => this.listen())
    this.lookLater()
  }
  /** Something was there, so more may follow. */
  sooner(): void {
    if (this.lookMs === FIRST_LOOK_MS) return
    this.lookMs = FIRST_LOOK_MS
    this.lookLater()
  }
  stop(): void {
    this.isStopped = true
    this.stopLook()
    // Until the word changes, its wait would keep the tables, long after the runtime has ended.
    Atomics.notify(this.words, this.word)
  }
  private listen(): void {
    if (this.isStopped) return
    const seen = Atomics.load(this.words, this.word)
    this.attempt(this.look)
    // What it found may have been the last that anybody wanted.
    if (this.isStopped) return
    const waiting = waitOnPage(this.words, this.word, seen)
    if (waiting.async) void waiting.value.then(() => this.listen())
    else queueMicrotask(() => this.listen())
  }
  /** What it throws goes to the browser's `error` event. The next look comes all the same. */
  private attempt(work: () => void): void {
    try {
      work()
    } catch (error) {
      if (!(error instanceof BrokenTable)) reportError(error)
    }
  }
  private lookLater(): void {
    if (this.isStopped) return
    // The look before may have asked for one already.
    this.stopLook()
    this.stopLook = lookLater(() => {
      this.lookMs = Math.min(LAST_LOOK_MS, this.lookMs * LOOK_GROWTH)
      this.attempt(this.onTimer)
      this.attempt(this.look)
      this.lookLater()
    }, this.lookMs)
  }
}
