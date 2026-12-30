import type { SimEvent } from "./events.ts"
import type { ActorHost } from "./host.ts"
import { TICKS_PER_MS } from "./events.ts"
import { timerQueue } from "./time.ts"

const WaitResult = { OK: "ok", NOT_EQUAL: "not-equal", TIMED_OUT: "timed-out" } as const
type WaitResult = (typeof WaitResult)[keyof typeof WaitResult]

type WaitView = Int32Array | BigInt64Array
type WaitAsyncAnswer =
  | { readonly async: false; readonly value: WaitResult }
  | { readonly async: true; readonly value: Promise<WaitResult> }

interface Waiter {
  readonly actor: ActorHost
  readonly settle: (result: WaitResult) => void
  timeout: SimEvent | undefined
}

/** `ToNumber` of a timeout: missing and `NaN` wait forever, and a negative one does not wait. */
function timeoutOf(timeout: unknown): number {
  const ms = Number(timeout)
  return Number.isNaN(ms) ? Infinity : Math.max(ms, 0)
}

/** Load through the engine, which checks the view and the index as a wait does. */
function loadShared(view: WaitView, index: number): number | bigint {
  if (!(view instanceof Int32Array) && !(view instanceof BigInt64Array)) {
    throw new TypeError("Atomics.waitAsync needs an Int32Array or a BigInt64Array")
  }
  if (!(view.buffer instanceof SharedArrayBuffer)) {
    throw new TypeError("Atomics.waitAsync needs shared memory")
  }
  return view instanceof Int32Array ? Atomics.load(view, index) : Atomics.load(view, index)
}

/**
 * Who waits on which shared word. A word is its buffer and byte offset, so views of different actors
 * and offsets meet. Loads and stores stay the engine's own.
 */
export class WaiterTable {
  private readonly words = new Map<ArrayBufferLike, Map<number, Waiter[]>>()

  /** A volume that only sent notifications must not keep its shared memory here. */
  get trackedBuffers(): number {
    return this.words.size
  }

  /** Waiters still registered, for the wait graph and leak checks. */
  waiting(): readonly string[] {
    const names: string[] = []
    for (const offsets of this.words.values()) {
      for (const [offset, waiters] of offsets) {
        for (const { actor } of waiters) names.push(`${actor.name} at byte ${offset}`)
      }
    }
    return names
  }

  /** How many waits of `actor` are registered. */
  waitsOf(actor: ActorHost): number {
    const waiters = Array.from(this.words.values()).flatMap((offsets) =>
      Array.from(offsets.values()).flat(),
    )
    return waiters.filter((waiter) => waiter.actor === actor).length
  }

  /** A dead actor wakes for nothing, and takes no notify from a live one. */
  drop(actor: ActorHost): void {
    for (const offsets of this.words.values()) {
      for (const waiters of offsets.values()) {
        const kept = waiters.filter((waiter) => waiter.actor !== actor)
        // In place, because the timeouts of the other waits hold this list.
        waiters.splice(0, waiters.length, ...kept)
      }
    }
  }

  /** The `Atomics` object `actor` sees. */
  atomicsFor(actor: ActorHost): object {
    return Object.assign(Object.create(Atomics) as object, {
      wait: () => {
        throw new Error("Atomics.wait would block every simulated actor")
      },
      waitAsync: (view: WaitView, index: number, expected: number | bigint, timeout?: number) =>
        this.wait(actor, view, index, expected, timeoutOf(timeout)),
      notify: (view: WaitView, index: number, count = Infinity) => {
        actor.enter("Atomics.notify")
        return this.notify(view, index, count)
      },
    })
  }

  private wait(
    actor: ActorHost,
    view: WaitView,
    index: number,
    expected: number | bigint,
    timeoutMs: number,
  ): WaitAsyncAnswer {
    actor.enter("Atomics.waitAsync")
    if (loadShared(view, index) !== expected) return { async: false, value: WaitResult.NOT_EQUAL }
    if (timeoutMs === 0) return { async: false, value: WaitResult.TIMED_OUT }
    const { promise, resolve } = Promise.withResolvers<WaitResult>()
    const waiter: Waiter = { actor, settle: resolve, timeout: undefined }
    const waiters = this.waitersOf(view, index)
    waiters.push(waiter)
    if (timeoutMs !== Infinity) this.armTimeout(waiter, waiters, timeoutMs)
    return { async: true, value: promise }
  }

  private waitersOf(view: WaitView, index: number): Waiter[] {
    const offsets = this.words.getOrInsertComputed(view.buffer, () => new Map<number, Waiter[]>())
    return offsets.getOrInsertComputed(view.byteOffset + index * view.BYTES_PER_ELEMENT, () => [])
  }

  private armTimeout(waiter: Waiter, waiters: Waiter[], timeoutMs: number): void {
    waiter.timeout = waiter.actor.post({
      kind: "wait-timeout",
      queue: timerQueue(waiter.actor),
      delay: Math.ceil(timeoutMs * TICKS_PER_MS),
      byDueTime: true,
      run: () => {
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.settle(WaitResult.TIMED_OUT)
      },
    })
  }

  private notify(view: WaitView, index: number, count: number): number {
    // Checks the arguments, and wakes nobody: no simulated wait reaches the engine.
    Atomics.notify(view as Int32Array, index, 0)
    const limit = Math.max(0, Math.trunc(count))
    const offset = view.byteOffset + index * view.BYTES_PER_ELEMENT
    const waiters = this.words.get(view.buffer)?.get(offset)
    if (!waiters) return 0
    const woken = waiters.splice(0, limit)
    for (const waiter of woken) wake(waiter)
    return woken.length
  }
}

function wake(waiter: Waiter): void {
  if (waiter.timeout) waiter.timeout.cancelled = true
  waiter.actor.post({
    kind: "wake",
    queue: `wakes:${waiter.actor.name}`,
    delay: waiter.actor.transit(),
    run: () => waiter.settle(WaitResult.OK),
  })
}
