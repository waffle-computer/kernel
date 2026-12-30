/**
 * How the page calls code that isn't ours. There are two kinds of callbacks. One takes part in an operation: what it throws
 * fails that operation, and whoever runs the operation catches it. The other only listens. Neither is ever called with the
 * kernel's lock held.
 */
import { BrokenTable } from "../../core.ts"
import { nextTurn } from "../../tables/sleep.ts"

type Callback<Given extends readonly unknown[]> = (...given: Given) => unknown

/**
 * Calls one that takes part and has nothing to answer. Throws what that throws. An answer is an error too: whoever gives a
 * promise expects that somebody waits for it. `refusal` says so.
 */
export function takePart<Given extends readonly unknown[]>(
  callback: Callback<Given>,
  refusal: string,
  ...given: Given
): void {
  const answer = callback(...given)
  if (answer === undefined) return
  if (answer instanceof Promise) answer.catch(() => {})
  throw new TypeError(refusal)
}

/** The browser's `error` event gets it. Node has no such thing, so there it is only printed. */
export function report(error: unknown): void {
  if (error instanceof BrokenTable) return
  if ("reportError" in globalThis) reportError(error)
  else console.error(error)
}
/** From a task of its own, so that nothing here stops half way. */
export function reportLater(error: unknown): void {
  void nextTurn().then(() => report(error))
}
/** Calls a listener. Whatever it throws, or its promise is rejected with, changes nothing here. */
export function tell<Given extends readonly unknown[]>(
  listener: Callback<Given>,
  ...given: Given
): void {
  try {
    const answer = listener(...given)
    if (answer instanceof Promise) answer.catch(reportLater)
  } catch (error) {
    reportLater(error)
  }
}

/** One who listens. What comes while it runs waits until it is through, so it is never called inside itself. */
class Listening<Given extends readonly unknown[]> {
  private readonly news: Given[] = []
  private isRunning = false
  private isOver = false

  constructor(private readonly listener: Callback<Given>) {}
  hear(given: Given): void {
    this.news.push(given)
    if (this.isRunning) return
    this.isRunning = true
    for (let next = this.news.shift(); next && !this.isOver; next = this.news.shift())
      tell(this.listener, ...next)
    this.isRunning = false
  }
  end(): void {
    this.isOver = true
  }
}
/** All who listen to one thing. Each hears of it, whatever the others do. */
export class Listeners<Given extends readonly unknown[]> {
  private readonly all = new Set<Listening<Given>>()

  /** Answers how to end it. The same function may listen twice. */
  add(listener: Callback<Given>): () => void {
    const listening = new Listening(listener)
    this.all.add(listening)
    return () => {
      listening.end()
      this.all.delete(listening)
    }
  }
  /** Those who come while this runs hear of the next one. */
  tell(...given: Given): void {
    for (const listening of Array.from(this.all)) listening.hear(given)
  }
}
