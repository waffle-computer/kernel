import { MessageChannelConstructor } from "../../../proc/intrinsics/channels.ts"

/** So much of one command goes through the page in one turn. Then others get theirs. */
const TURN_BYTES = 256 * 1024
/** The least that a piece counts, because whoever gets it takes some time too. So 32 small ones fill a turn. */
const PIECE_BYTES = 8 * 1024

/**
 * Lets the page do other things before more output comes. A message does it, not a timer: a hidden page gets its timers up to a
 * second late.
 */
export function nextTurn(): Promise<void> {
  const { port1, port2 } = new MessageChannelConstructor()
  const { promise, resolve } = Promise.withResolvers<void>()
  port1.onmessage = () => {
    port1.close()
    resolve()
  }
  port2.postMessage(null)
  return promise
}

/** What one command may do in a turn of the page. All of its streams share it. */
export class TurnShare {
  private left = TURN_BYTES
  private next: Promise<void> | undefined

  /** Counts a piece of `bytes`. Answers what to wait for once this turn has had enough. */
  spend(bytes: number): Promise<void> | undefined {
    this.left -= Math.max(bytes, PIECE_BYTES)
    if (this.left > 0) return undefined
    return (this.next ??= this.renew())
  }
  private async renew(): Promise<void> {
    await nextTurn()
    this.left = TURN_BYTES
    this.next = undefined
  }
}
