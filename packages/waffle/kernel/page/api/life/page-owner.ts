/** One page has one runtime at a time. Every copy of this code that the page has loaded sees the same one. */
import {
  type RuntimeAvailability,
  RuntimeAvailabilityState as State,
} from "../../../../core/control/page-owner.ts"

const KEY = Symbol.for("waffle.runtime.owner")
const page = globalThis as typeof globalThis & { [KEY]?: () => RuntimeAvailability }
const FREE: RuntimeAvailability = Object.freeze({ state: State.Free })

/** Whether the page can make a runtime now. Knowing it gives no right to: only `createRuntime` takes the page. */
export const runtimeAvailability = (): RuntimeAvailability => page[KEY]?.() ?? FREE

/**
 * Whether this page can share memory with its Workers. Browsers allow that only on a page that is isolated from other origins. Node
 * and Bun always do, and have no word for it.
 */
export function sharesMemory(): boolean {
  const { crossOriginIsolated }: { readonly crossOriginIsolated?: boolean } = globalThis
  return crossOriginIsolated !== false && "SharedArrayBuffer" in globalThis
}

/** Takes the page for one runtime. Answers how to give it back, which counts once. */
export function takePage(): () => void {
  if (page[KEY]) throw new Error("A live page runtime already owns this page")
  const left = new AbortController()
  const released = (signal?: AbortSignal): Promise<void> => whenLeft(left.signal, signal)
  const held: RuntimeAvailability = Object.freeze({
    state: State.Held,
    changed: released,
    released,
  })
  const owner = (): RuntimeAvailability => held
  page[KEY] = owner
  return () => {
    if (page[KEY] !== owner) return
    delete page[KEY]
    left.abort()
  }
}
/** Whoever stops waiting leaves nothing behind at an owner that may stay for as long as the page does. */
async function whenLeft(left: AbortSignal, signal: AbortSignal | undefined): Promise<void> {
  signal?.throwIfAborted()
  if (left.aborted) return
  const { promise, resolve, reject } = Promise.withResolvers<void>()
  const over = new AbortController()
  const once = { once: true, signal: over.signal }
  left.addEventListener("abort", () => resolve(), once)
  signal?.addEventListener("abort", () => reject(signal.reason), once)
  try {
    await promise
  } finally {
    over.abort()
  }
}
