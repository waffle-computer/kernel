/** What a page has of its browser, for a system that runs without one. */
import { spyOn } from "bun:test"
import type { Locks } from "../../../store/disk/web-locks.ts"

/** Whoever asks waits for all who have asked before. */
export class PlayedLocks implements Locks {
  private readonly last = new Map<string, Promise<unknown>>()
  /** The names of those that somebody has now. */
  readonly held = new Set<string>()
  /** A browser may need a moment before it gives a lock. */
  constructor(private readonly slowMs = 0) {}
  async request<T>(
    name: string,
    _: LockOptions,
    use: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    const before = this.last.get(name)
    const mine = Promise.withResolvers<void>()
    this.last.set(name, mine.promise)
    await before
    if (this.slowMs > 0) await Bun.sleep(this.slowMs)
    this.held.add(name)
    try {
      return await use({ name, mode: "exclusive" })
    } finally {
      this.held.delete(name)
      mine.resolve()
    }
  }
}

/** Says nothing, unless a test speaks for it. */
export class PlayedWorker extends EventTarget {
  isEnded = false
  onmessage: ((event: Pick<MessageEvent, "data">) => void) | null = null
  onerror: ((event: Pick<ErrorEvent, "message">) => void) | null = null
  postMessage(): void {}
  terminate(): void {
    this.isEnded = true
  }
}

/** The site has no programs. Answers how to end that. */
export function playNoPrograms(): () => void {
  const fetches = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(async () => Response.json({ programs: [] }), { preconnect: () => {} }),
  )
  return () => fetches.mockRestore()
}
