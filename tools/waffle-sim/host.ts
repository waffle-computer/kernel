import type { SimEvent, Tick } from "./events.ts"
import type { RandomStream } from "./random.ts"

/** Work queued for one actor. */
export interface ActorWork {
  readonly kind: string
  /** Events of one queue run in order. */
  readonly queue: string
  readonly detail?: unknown
  /** The least time before it may run. */
  readonly delay?: Tick
  /** Ordered by due time alone, as timers are, instead of behind the queue's last event. */
  readonly byDueTime?: boolean
  readonly run: () => void
}

/** What a simulated global needs from the actor it serves. */
export interface ActorHost {
  /** Role, ID and incarnation, such as `kernel#2`. */
  readonly name: string
  readonly alive: boolean
  readonly entropy: RandomStream
  readonly now: Tick
  /** Virtual time when this incarnation started. */
  readonly bornAt: Tick
  /** Throw unless the scheduler is running this actor. Every simulated global calls it first. */
  enter(api: string): void
  post(work: ActorWork): SimEvent
  /** The program ran into `error` and nobody in it will do anything about that. */
  failed(error: unknown): void
  /** A drawn delay for something that crosses to another actor or a device. */
  transit(): Tick
}
