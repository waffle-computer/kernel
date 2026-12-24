import { Head } from "../../kernel/core.ts"
import { NO_ERROR } from "./head-values.ts"

/** Wait this long before a disk that did not take a save is asked again, then twice as long, up to the most. */
const FIRST_MS = 1000
const MOST_MS = 30_000
/** After a failed save, rest this many times as long as it took. */
const RESTS = 9

/** When a disk that refuses is asked again without a program that waits for it. */
export class Retries {
  /** The next try, also when nobody changes anything: room can come from outside. */
  at = 0
  private pauseMs = FIRST_MS
  private startedAt = 0
  /** `CHANGES` when the last save began. */
  private seen = 0
  /** No earlier than this for what programs change, so that a disk that stays full is kept busy a tenth of the time at most. */
  restUntil = 0
  constructor(private readonly w: Int32Array) {}

  begin(): void {
    this.startedAt = performance.now()
    this.seen = Atomics.load(this.w, Head.CHANGES)
  }
  end(isRefusing: boolean): void {
    if (!isRefusing) {
      this.at = 0
      this.restUntil = 0
      this.pauseMs = FIRST_MS
      return
    }
    const now = performance.now()
    const isSaved = this.w[Head.SYNC_ERRNO] === NO_ERROR
    this.restUntil = isSaved ? 0 : now + RESTS * (now - this.startedAt)
    // A program asked before the next try was due, and that stays as it is.
    if (now < this.at) return
    this.at = now + this.pauseMs
    this.pauseMs = Math.min(this.pauseMs * 2, MOST_MS)
  }

  /** The disk did not take the last save. */
  private get isRefused(): boolean {
    return this.w[Head.SYNC_ERRNO] !== NO_ERROR
  }
  private get isChanged(): boolean {
    return Atomics.load(this.w, Head.CHANGES) !== this.seen
  }
  /**
   * Something has changed since. While a disk refuses, only calls that need no room do that, and a file that is gone or
   * shorter can be all it takes. The error doesn't matter: a full device is an `InvalidStateError` in WebKit, like much else.
   */
  get hasNews(): boolean {
    return this.isRefused && this.isChanged
  }
  get waitsForNews(): boolean {
    return this.isRefused && !this.isChanged
  }
}
