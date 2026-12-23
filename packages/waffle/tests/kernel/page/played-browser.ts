/** What a start asks of a browser, without one. */
import type { Locks } from "../../../store/disk/web-locks.ts"

/** Whoever asks waits for all who have asked before. */
export class PlayedLocks implements Locks {
  private readonly last = new Map<string, Promise<unknown>>()
  async request<T>(
    name: string,
    _: LockOptions,
    use: (lock: Lock | null) => T,
  ): Promise<Awaited<T>> {
    const before = this.last.get(name)
    const mine = Promise.withResolvers<void>()
    this.last.set(name, mine.promise)
    await before
    try {
      return await use({ name, mode: "exclusive" })
    } finally {
      mine.resolve()
    }
  }
}

/** Says nothing, unless a test speaks for it. */
export class PlayedWorker {
  isEnded = false
  onmessage: ((event: Pick<MessageEvent, "data">) => void) | null = null
  onerror: ((event: Pick<ErrorEvent, "message">) => void) | null = null
  postMessage(): void {}
  terminate(): void {
    this.isEnded = true
  }
}
