/**
 * A long write into an empty pipe may go on where its ring begins. Then both ends of the pipe move on by the same amount, first the
 * one that is read, and no byte goes in or out with that. Only the core in Rust does this.
 */
import type { Note, Rules } from "../../threads.ts"

/** An empty pipe has begun anew. */
export const BEGAN_ANEW = "pipe.began-anew"
/** The page took that back, because the writer had ended before its call was over. */
export const TAKEN_BACK = "pipe.began-anew-in-vain"

export class Beginnings {
  /** By how much only the end that is read has moved. */
  private ahead = 0
  /** By how much both have moved last, and how often bytes have gone in since. */
  private together = 0
  private puts = 0
  constructor(
    private readonly rules: Rules,
    private readonly property: string,
  ) {}
  /** A writer moves the end that is read, while `held` bytes are in the pipe. */
  begin({ actor, a, b, step }: Note, held: number): void {
    this.rules.always(
      this.property,
      held === 0,
      "a writer left out bytes that nobody had read",
      `actor ${actor} at step ${step}, with ${held} bytes in the pipe`,
    )
    this.ahead = b - a
  }
  /** Whether the end that is written only follows the other one with this. Otherwise bytes have gone in. */
  isFollowing({ a, b, step }: Note): boolean {
    if (this.ahead === 0) {
      this.puts++
      return false
    }
    this.compare(b - a, step)
    this.together = this.ahead
    this.ahead = this.puts = 0
    this.rules.sometimes(BEGAN_ANEW)
    return true
  }
  /** The page puts back the end that is written. Whether that was such a move, and not bytes that had gone in. */
  isTakenBack({ a, b, step }: Note): boolean {
    if (this.together === 0 || this.puts > 0) {
      this.puts--
      return false
    }
    this.ahead = this.together
    this.together = 0
    this.compare(a - b, step)
    return true
  }
  /** Then it puts back the end that is read. */
  takeBack({ a, b, step }: Note): void {
    this.compare(a - b, step)
    this.ahead = 0
    this.rules.sometimes(TAKEN_BACK)
  }
  /** Nobody is at work in the pipe. */
  end(step: number): void {
    this.compare(0, step)
  }
  private compare(moved: number, step: number): void {
    this.rules.always(
      this.property,
      moved === this.ahead,
      "only one end of an empty pipe moved on",
      `the other one moved by ${moved} of ${this.ahead} bytes at step ${step}`,
    )
  }
}
