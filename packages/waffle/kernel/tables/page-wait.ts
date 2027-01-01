/**
 * `Atomics.waitAsync` for a page. Firefox keeps the promise of an unfinished wait alive, and through it the whole page
 * with its memory and its programs' code, so a reloaded tab kept every page it had shown (Mozilla bug 2077868). A time
 * limit does not help, because nothing ends it any more once the page is gone. So all waits end when the page goes away
 * for good. A Worker needs none of this: its waits end with it.
 */
interface Wait {
  readonly words: Int32Array
  readonly at: number
}
/** A word that somebody else changes from `seen`, and notifies then. */
export interface Awaited {
  readonly w: Int32Array
  readonly at: number
  readonly seen: number
}
type Waiting = ReturnType<typeof Atomics.waitAsync>

const waits = new Set<Wait>()
let isGone = false
const NEVER: Waiting = { async: true, value: new Promise(() => {}) }

globalThis.addEventListener?.("pagehide", (event) => {
  // A script on the page may send one of its own. A page that is kept for the back button goes on where it was.
  if (!event.isTrusted || (event as PageTransitionEvent).persisted) return
  isGone = true
  for (const { words, at } of waits) Atomics.notify(words, at)
})

export function waitOnPage(
  words: Int32Array,
  at: number,
  seen: number,
  limitMs = Infinity,
): Waiting {
  if (isGone) return NEVER
  const waiting = Atomics.waitAsync(words, at, seen, limitMs)
  if (!waiting.async) return waiting
  const wait: Wait = { words, at }
  waits.add(wait)
  const value = waiting.value.then((outcome) => {
    waits.delete(wait)
    return outcome
  })
  return { async: true, value }
}
