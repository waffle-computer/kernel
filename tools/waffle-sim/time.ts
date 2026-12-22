import { TICKS_PER_MS, type SimEvent, type Tick } from "./events.ts"
import type { ActorHost } from "./host.ts"

/** Wall time when a world begins. */
const EPOCH_MS = Date.UTC(2026, 0, 1)

/**
 * Some time passes before even a timer of 0 ms fires. Code that sets one timer after the other until
 * the clock reaches a fraction of a millisecond would otherwise never get there.
 */
const SHORTEST_WAIT: Tick = 100

/** All timers of an actor share a queue: those due together fire in the order they were set. */
export function timerQueue(actor: ActorHost): string {
  return `timers:${actor.name}`
}

function wallMs(at: Tick): number {
  return EPOCH_MS + Math.floor(at / TICKS_PER_MS)
}

/** The `Date` constructor `actor` sees. */
export function dateFor(actor: ActorHost): typeof Date {
  const now = () => {
    actor.enter("Date")
    return wallMs(actor.now)
  }
  return class SimDate extends Date {
    constructor(...args: [] | [value: string | number | Date]) {
      super(args.length === 0 ? now() : args[0])
    }

    static override now(): number {
      return now()
    }
  } as typeof Date
}

export function performanceFor(actor: ActorHost): object {
  return {
    /** Read late: an actor is born when it boots, after its globals are made. */
    get timeOrigin(): number {
      return EPOCH_MS + actor.bornAt / TICKS_PER_MS
    },
    now: () => {
      actor.enter("performance.now")
      return (actor.now - actor.bornAt) / TICKS_PER_MS
    },
  }
}

type TimerCallback = (...args: unknown[]) => void

/** One actor's `setTimeout`, `setInterval` and `AbortSignal`. */
export class Timers {
  private readonly armed = new Map<number, SimEvent>()
  private lastId = 0

  constructor(private readonly actor: ActorHost) {}

  readonly set = (callback: TimerCallback, ms?: number, ...args: unknown[]): number =>
    this.start("setTimeout", callback, ms, args, false)

  readonly setRepeating = (callback: TimerCallback, ms?: number, ...args: unknown[]): number =>
    this.start("setInterval", callback, ms, args, true)

  readonly clear = (id?: number): void => {
    this.actor.enter("clearTimeout")
    const event = this.armed.get(id!)
    if (event) event.cancelled = true
    this.armed.delete(id!)
  }

  /**
   * `AbortSignal` with a virtual `timeout`, and an `any` whose signals end with the actor. The engine
   * can keep a signal from `any` until it is aborted, with all that its listeners reach. Those of
   * killed actors kept whole worlds in memory.
   */
  abortSignal(): typeof AbortSignal {
    const timeout = (ms: number): AbortSignal => {
      this.actor.enter("AbortSignal.timeout")
      const controller = new AbortController()
      this.post("abort-timeout", ms, () => {
        controller.abort(new DOMException("The operation timed out.", "TimeoutError"))
      })
      return controller.signal
    }
    const { ended } = this.actor
    const any = (signals: Iterable<AbortSignal>): AbortSignal => {
      const signal = AbortSignal.any(Array.from(signals).concat(ended))
      // The first listener, so that no code of the actor hears of its end.
      signal.addEventListener("abort", (event) => {
        if (ended.aborted) event.stopImmediatePropagation()
      })
      return signal
    }
    const simulated = new Map<string | symbol, unknown>([
      ["timeout", timeout],
      ["any", any],
    ])
    return new Proxy(AbortSignal, {
      get: (target, key) => simulated.get(key) ?? (Reflect.get(target, key) as unknown),
    })
  }

  private start(
    kind: string,
    callback: TimerCallback,
    ms: number | undefined,
    args: readonly unknown[],
    repeat: boolean,
  ): number {
    this.actor.enter(kind)
    if (typeof callback !== "function") throw new TypeError(`${kind} needs a function`)
    this.lastId += 1
    const id = this.lastId
    // Browsers convert the delay to a signed 32-bit integer, so a huge one fires at once.
    const delayMs = Math.max(0, Number(ms ?? 0) | 0)
    const arm = (): void => {
      this.armed.set(id, this.post(kind, delayMs, fire))
    }
    const fire = (): void => {
      if (!repeat) this.armed.delete(id)
      try {
        callback(...args)
      } finally {
        if (repeat && this.armed.has(id)) arm()
      }
    }
    arm()
    return id
  }

  private post(kind: string, ms: number, run: () => void): SimEvent {
    return this.actor.post({
      kind,
      queue: timerQueue(this.actor),
      detail: ms,
      delay: Math.max(ms * TICKS_PER_MS, SHORTEST_WAIT),
      byDueTime: true,
      run,
    })
  }
}
