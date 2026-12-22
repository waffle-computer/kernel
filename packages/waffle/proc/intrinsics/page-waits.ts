import {
  atomicsNotify,
  Int32ArrayConstructor,
  MapConstructor,
  mapDelete,
  mapForEach,
  mapSet,
  reflectApply,
  typedArrayBuffer,
  typedArrayByteOffset,
} from "./core.ts"

/** What `Atomics.waitAsync` returns. */
export type WaitAsyncResult =
  | { async: false; value: string }
  | { async: true; value: Promise<string> }
type WaitWord = Int32Array | BigInt64Array
type NativeWaitAsync = (
  array: WaitWord,
  index: number,
  value: number | bigint,
  timeout?: number,
) => WaitAsyncResult
interface PendingWait {
  /** Weak, so that a wait nobody can end any more does not keep its memory. */
  readonly buffer: WeakRef<ArrayBufferLike>
  readonly byteOffset: number
}
/** Calls its argument when the page goes away and cannot come back. */
type PageEnd = (ended: () => void) => void

const PAGEHIDE_EVENT = "pagehide"
const PromiseConstructor = Promise
const WeakRefConstructor = WeakRef
const weakRefDeref = WeakRef.prototype.deref
const promiseThen = Promise.prototype.then

/** The part of a window used here. Consumers may compile this file without the DOM's types. */
interface PageRealm {
  readonly document?: object
  addEventListener?(type: string, listener: (event: PageHide) => void): void
}
interface PageHide {
  readonly isTrusted: boolean
  readonly persisted?: boolean
}

/** The end of this realm's page, or undefined in a Worker and outside a browser. */
function ownPageEnd(): PageEnd | undefined {
  const page = globalThis as unknown as PageRealm
  if (!page.document || typeof page.addEventListener !== "function") return undefined
  return (ended) => {
    page.addEventListener!(PAGEHIDE_EVENT, (event) => {
      // A script may give its own event this name, and one from an element bubbles up to here. The
      // browser sends a real one to this window alone. A page kept for the back button goes on
      // waiting where it was.
      if (event.isTrusted && event.persisted === false) ended()
    })
  }
}

/**
 * `native`, with the page's unfinished waits ended when the page goes away.
 *
 * Firefox keeps the promise of an unfinished wait alive until the wait ends. What runs after the
 * wait can usually reach the shared memory it watches, so nothing ever ends it, and a reloaded tab
 * keeps every page it has shown (https://bugzilla.mozilla.org/show_bug.cgi?id=2077868). The rule is
 * the same in every engine. A wait begun after the end never settles, so that a loop woken by the
 * end stops at its next wait. A Worker needs none of this: its waits end with its thread.
 * `document.open()` removes the listener. That page goes on waiting as before, and only a later end
 * goes unnoticed.
 */
export function pageWaits(native: NativeWaitAsync, end = ownPageEnd()): NativeWaitAsync {
  if (!end || typeof native !== "function") return native
  const pending = new MapConstructor<PendingWait, undefined>()
  let gone = false
  end(() => {
    gone = true
    mapForEach(pending, (_, { buffer, byteOffset }) => {
      const memory = reflectApply(weakRefDeref, buffer, []) as ArrayBufferLike | undefined
      if (memory) atomicsNotify(new Int32ArrayConstructor(memory, byteOffset, 1), 0)
    })
  })
  return (array, index, value, timeout) => {
    if (gone) return { async: true, value: new PromiseConstructor<string>(() => {}) }
    const waiting = native(array, index, value, timeout)
    if (!waiting.async) return waiting
    const wait: PendingWait = {
      buffer: new WeakRefConstructor(typedArrayBuffer(array)),
      byteOffset: typedArrayByteOffset(array) + index * array.BYTES_PER_ELEMENT,
    }
    const settled = () => void mapDelete(pending, wait)
    mapSet(pending, wait, undefined)
    void reflectApply(promiseThen, waiting.value, [settled, settled])
    return waiting
  }
}
