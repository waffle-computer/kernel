/**
 * How the page calls code that isn't ours. There are two kinds of callbacks. One takes part in an operation: what it throws
 * fails that operation, and whoever runs the operation catches it. The other only listens, and is called through this file.
 * Neither is ever called with the kernel's lock held.
 */
type Listener<Given extends readonly unknown[]> = (...given: Given) => unknown

/** The browser's `error` event gets it, from a task of its own, so that nothing here stops half way. */
export function reportLater(error: unknown): void {
  queueMicrotask(() => reportError(error))
}
/** Calls a listener. Whatever it throws, or its promise is rejected with, changes nothing here. */
export function tell<Given extends readonly unknown[]>(
  listener: Listener<Given>,
  ...given: Given
): void {
  try {
    const answer = listener(...given)
    if (answer instanceof Promise) answer.catch(reportLater)
  } catch (error) {
    reportLater(error)
  }
}

/** All who listen to one thing. Each hears of it, whatever the others do. */
export class Listeners<Given extends readonly unknown[]> {
  private readonly all = new Set<{ readonly listener: Listener<Given> }>()

  /** Answers how to end it. The same function may listen twice. */
  add(listener: Listener<Given>): () => void {
    const entry = { listener }
    this.all.add(entry)
    return () => void this.all.delete(entry)
  }
  /** Those who come while this runs hear of the next one. */
  tell(...given: Given): void {
    for (const entry of Array.from(this.all))
      if (this.all.has(entry)) tell(entry.listener, ...given)
  }
}
