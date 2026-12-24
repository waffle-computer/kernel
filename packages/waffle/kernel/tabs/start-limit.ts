/** How long a tab waits for Workers that it has started. One that the browser has ended in silence never comes. */

/**
 * That is loading a script, over a slow line too. It is counted in short looks, because time also passes while the browser has
 * stopped the page.
 */
const START_LIMIT_MS = 20_000
const LOOKS = 20
/** Each start that fails gives the next one twice as long, up to this many times. A line that is slower than that has to get there too. */
const MOST_DOUBLINGS = 4

/** Settled when the start is over or has taken too long. Answers whether it was too long. `failures`: how many failed just before it. */
export async function takesTooLong(
  isOver: () => boolean,
  failures: number,
  limitMs = START_LIMIT_MS,
): Promise<boolean> {
  const lookMs = (limitMs * 2 ** Math.min(failures, MOST_DOUBLINGS)) / LOOKS
  for (let look = 0; look < LOOKS; look++) {
    await new Promise((resolve) => setTimeout(resolve, lookMs))
    if (isOver()) return false
  }
  return true
}
