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

/**
 * WebKit loses some wake-ups, so a page also looks by itself now and then. That needs a timer, and in a page that has been hidden
 * for some seconds Safari runs timers up to 0.2 s late. While one is overdue, WebKit delivers no message to the page either
 * (`ThreadTimers::updateSharedTimer`): a key that somebody types in another tab waits as well. So a hidden page looks rarely, and
 * once as soon as it is seen again.
 */
const HIDDEN_LOOK_MS = 5000
type Shown = EventTarget & Pick<Document, "hidden">
const pauseOf = (ms: number, page: Shown | undefined): number =>
  page?.hidden ? Math.max(ms, HIDDEN_LOOK_MS) : ms

/** Calls `look` once, after `ms` or, in a hidden page, later. Answers how to stop that. */
export function lookLater(
  look: () => void,
  ms: number,
  page: Shown | undefined = globalThis.document,
): () => void {
  const stop = (): void => {
    clearTimeout(timer)
    page?.removeEventListener("visibilitychange", now)
  }
  const now = (): void => {
    stop()
    look()
  }
  const timer = setTimeout(now, pauseOf(ms, page))
  if (page?.hidden) page.addEventListener("visibilitychange", now)
  return stop
}
/** Until somebody has changed the word from `seen`, or it is time for a look. */
export async function changeOrLook(
  words: Int32Array,
  at: number,
  seen: number,
  ms: number,
  page: Shown | undefined = globalThis.document,
): Promise<void> {
  const waiting = waitOnPage(words, at, seen, pauseOf(ms, page))
  if (!waiting.async) return
  const { promise, resolve } = Promise.withResolvers<void>()
  const stop = lookLater(resolve, ms, page)
  void waiting.value.then(() => resolve())
  await promise
  stop()
}
