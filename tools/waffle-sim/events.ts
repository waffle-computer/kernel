import TinyQueue from "tinyqueue"

/** Virtual time in whole microseconds since the world began. */
export type Tick = number
export const TICKS_PER_MS = 1_000

/** Whose turn an event is. */
export interface Recipient {
  readonly alive: boolean
  readonly frozen: boolean
}

export interface SimEvent<Target extends Recipient = Recipient> {
  readonly id: number
  /** The event that scheduled this one. */
  readonly cause: number
  readonly due: Tick
  /** Events of one queue run in order. */
  readonly queue: string
  readonly kind: string
  readonly detail: unknown
  /** `undefined` for the world's own work, such as a kill. */
  readonly target: Target | undefined
  readonly run: () => void
  cancelled: boolean
}

/** Whether an event may still run. Work for a dead incarnation is dropped with it. */
function isLive(event: SimEvent): boolean {
  return !event.cancelled && (event.target?.alive ?? true)
}

/**
 * Pending events. `later` holds those whose time has not come, and `ready` those it has, by queue.
 * Time only moves when nothing can run now, and then straight to the next event.
 */
export class EventQueue<Target extends Recipient> {
  now: Tick = 0
  private readonly later = new TinyQueue<SimEvent<Target>>(
    [],
    (a, b) => a.due - b.due || a.id - b.id,
  )
  private readonly ready = new Map<string, SimEvent<Target>[]>()
  private readonly lastDue = new Map<string, Tick>()

  /** When an event `delay` from now may run without passing the one ahead of it in `queue`. */
  dueInOrder(queue: string, delay: Tick): Tick {
    const due = Math.max(this.now + delay, this.lastDue.get(queue) ?? 0)
    this.lastDue.set(queue, due)
    return due
  }

  add(event: SimEvent<Target>): void {
    this.later.push(event)
  }

  /** The head of every queue that can run now, oldest first. Moves time if it has to. */
  eligible(): readonly SimEvent<Target>[] {
    for (;;) {
      this.admitDue()
      const heads = this.heads()
      if (heads.length > 0) return heads
      const next = this.nextLive()
      if (!next) return []
      this.now = next.due
    }
  }

  take(event: SimEvent<Target>): void {
    const queued = this.ready.get(event.queue)!
    queued.shift()
    if (queued.length === 0) this.ready.delete(event.queue)
  }

  /** How many events of `queue` may still run. */
  pending(queue: string): number {
    const waiting = this.later.data.concat(this.ready.get(queue) ?? [])
    return waiting.filter((event) => event.queue === queue && isLive(event)).length
  }

  private admitDue(): void {
    while ((this.nextLive()?.due ?? Infinity) <= this.now) {
      const event = this.later.pop()!
      const queued = this.ready.get(event.queue)
      if (queued) queued.push(event)
      else this.ready.set(event.queue, [event])
    }
  }

  /** The next event that has not come due, after dropping those that never will. */
  private nextLive(): SimEvent<Target> | undefined {
    while (this.later.length > 0 && !isLive(this.later.peek()!)) this.later.pop()
    return this.later.peek()
  }

  private heads(): readonly SimEvent<Target>[] {
    const heads: SimEvent<Target>[] = []
    for (const [queue, queued] of this.ready) {
      while (queued.length > 0 && !isLive(queued[0]!)) queued.shift()
      const head = queued[0]
      if (!head) this.ready.delete(queue)
      else if (!head.target?.frozen) heads.push(head)
    }
    return heads.toSorted((a, b) => a.id - b.id)
  }
}
