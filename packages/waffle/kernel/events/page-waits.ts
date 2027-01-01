/** How a page waits for a change that it may not hear of. */
import { waitOnPage } from "../tables/page-wait.ts"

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
