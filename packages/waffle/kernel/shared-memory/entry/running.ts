/** One thread of a program, from its first store in an image to its last one there, and how it waits in its exchanges. */
import { EAGAIN } from "../../../core/control/errno.ts"
import { RECHECK_MS } from "../delivery/mail.ts"
import type { EntryHost, Pause, Steps, ThreadTurns, Wait } from "./contract.ts"
import type { LazyExchange } from "./lazy.ts"
import { NO_ROOM } from "./notes.ts"

/** What a thread has to have before it can go on, and never gets. */
export class Missing extends Error {
  constructor(what: string, cause: unknown) {
    super(`No ${what}`, { cause })
  }
}
export class Running {
  private canStore = false
  /** It is in a call that began with bringing its stores to the files, and has not run since. */
  private hasPublished = false
  /** The address of its room for exchanges, when it has to give that back. */
  room = NO_ROOM

  constructor(
    readonly turns: ThreadTurns,
    readonly exchange: LazyExchange,
    readonly caller: number,
    /** Its memory, by the number in the kernel's table. */
    readonly memory: number,
    private readonly host: Pick<EntryHost, "buffers" | "signalOf">,
  ) {}

  get isIn(): boolean {
    return this.canStore
  }
  get isPublished(): boolean {
    return this.hasPublished
  }
  publishes(isPublished: boolean): void {
    this.hasPublished = isPublished
  }

  start(): Steps<void, Pause> {
    this.canStore = true
    return this.waiting(this.turns.start())
  }
  enter(): Steps<void, Pause> {
    this.canStore = true
    return this.waiting(this.turns.enter())
  }
  /** Before a sleep of its own, and at the end. A throw that ends no program has changed nothing. */
  leave(): void {
    const wasIn = this.canStore
    this.canStore = false
    try {
      this.turns.leave()
    } catch (error) {
      this.canStore = wasIn && this.host.signalOf(error) === undefined
      throw error
    }
  }
  /** It could not start. Nobody else knows whether it is in, and it isn't when that has failed. */
  abandon(): void {
    this.canStore = false
    try {
      this.turns.leave()
    } catch {}
  }

  /**
   * The thread stays in while an exchange waits, because it counts for the exchanges of others, and can't begin a second one before
   * this is finished. It runs nothing meanwhile.
   */
  *waiting<T>(steps: Steps<T>): Steps<T, Pause> {
    for (;;) {
      const step = steps.next()
      if (step.done) return step.value
      yield* this.until(step.value)
    }
  }

  /** Until the exchange is here. Answers why it can't be had. */
  *loaded(): Steps<unknown, Pause> {
    const { exchange } = this
    if (exchange.isReady) return undefined
    let failure: unknown
    const ready = exchange.ready().catch((error: unknown) => void (failure = error))
    while (!exchange.isReady && failure === undefined) yield { settles: ready }
    return failure
  }

  /** Throws when what the thread waits for can never come. */
  private *until(wait: Wait): Steps<void, Pause> {
    if ("settles" in wait || "holder" in wait) return yield wait
    const { part } = wait
    let failure: unknown
    const coming = this.buffer(part).catch((error: unknown) => void (failure = error))
    // Its memory can be torn before the buffer comes, so the exchange looks at that now and then.
    yield { settles: Promise.race([coming, laterOn()]) }
    if (failure !== undefined) throw new Missing(`buffer for part ${part}`, failure)
  }
  private async buffer(part: number): Promise<void> {
    await this.exchange.ready()
    const errno = await this.host.buffers.request(part)
    if (errno !== 0 && errno !== EAGAIN) throw new Error(`The page has answered ${errno}`)
  }
}
const laterOn = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, RECHECK_MS))
