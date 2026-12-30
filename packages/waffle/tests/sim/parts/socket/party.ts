/** What the rules know of one process, and of the call that it is in. */
import { Errno } from "../../../../kernel/tables/layout.ts"
import { Comes, type End, type Result } from "./model.ts"
import { N } from "./plan.ts"

/** Nothing comes to more than this when somebody has to wait, and nobody may. */
const TURNED_AWAY = -Errno.AGAIN

/** These answer the number of an open file. */
export const GIVES_FILE: ReadonlySet<N> = new Set([N.MAKES, N.ACCEPTS])

export class Call {
  /** What it came to when the kernel looked last, with the lock. */
  seen: Result | undefined
  /** It has taken effect, and has to say this. */
  answer: number | undefined
  /** It has waited before its present try. */
  hasWaited = false
  /** It could go on, and a change that it has made did nothing of that. */
  isLeftOut = false
  constructor(
    readonly does: N,
    /** The socket has `O_NONBLOCK`. */
    readonly tries: boolean,
    /** What it comes to now. */
    readonly look: (hasWaited: boolean) => Result,
    /** Whether nobody has to call it yet although it could move a little. */
    readonly isShort: () => boolean = () => false,
  ) {}
  /** It looks, and changes nothing. */
  looks(): void {
    this.seen = this.look(this.hasWaited)
    this.isLeftOut = false
  }
  /** What it has to say, or nothing when it may not be over yet. A call that changes nothing takes effect with this. */
  due(): number | undefined {
    const { answer, isLeftOut, seen, tries } = this
    if (answer !== undefined || !seen || isLeftOut) return answer
    if (seen.comes === Comes.WAITS) return tries ? TURNED_AWAY : undefined
    if (seen.comes === Comes.MOVES || seen.comes === Comes.JOINS) return undefined
    seen.change()
    return seen.answer
  }
  /** Somebody who sleeps may do so at this moment. */
  mayWait(): boolean {
    const result = this.look(true)
    if (result.comes === Comes.WAITS) return true
    if (this.does !== N.WRITES || result.comes === Comes.JOINS) return false
    // Even the bytes that would draw a reset after shutdown need room before the writer is woken.
    return (result.comes === Comes.MOVES || result.answer > 0) && this.isShort()
  }
}
export class Party {
  call: Call | undefined
  /** Its side of a connection, or a socket that will be one. */
  end: End | undefined
  /** That socket has `O_NONBLOCK`. */
  tries = false
  /** It says that it doesn't use this side any more, or the listener. Nobody who is gone uses anything. */
  hasClosed = false
  hasLeft = false
  isGone = false
  isAsleep = false
  /** Its Worker has a block on loan, which the next step of its write fills. */
  hasBlock = false
  /** Its process was called since it last looked. */
  isCalled = false
  /** It has changed something, and may not have called all who wait for that yet. */
  isBusy = false
  /** It has made a change since it got the lock. */
  hasChanged = false
}
