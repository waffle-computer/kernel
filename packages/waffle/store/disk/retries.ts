import { StoreErrno as Errno, Head } from "../../kernel/core.ts"
import type { Answers } from "./answers.ts"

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
  constructor(
    private readonly w: Int32Array,
    private readonly answers: Answers,
  ) {}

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
    this.restUntil = !this.answers.isRefused ? 0 : now + RESTS * (now - this.startedAt)
    // A program asked before the next try was due, and that stays as it is.
    if (now < this.at) return
    this.at = now + this.pauseMs
    this.pauseMs = Math.min(this.pauseMs * 2, MOST_MS)
  }

  /** The disk did not take the last save, because it is full. */
  private get isFull(): boolean {
    return this.answers.refusal === Errno.NOSPC
  }
  private get isChanged(): boolean {
    return Atomics.load(this.w, Head.CHANGES) !== this.seen
  }
  /**
   * Something has changed since. On a full disk only calls that need no room do that, and a file that is gone or shorter can
   * be all it takes.
   */
  get hasNews(): boolean {
    return this.isFull && this.isChanged
  }
  get waitsForNews(): boolean {
    return this.isFull && !this.isChanged
  }
}
