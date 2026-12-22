import type { Locks } from "../files/src/shared/web-locks.ts"

/**
 * The browser's Web Locks, which a test can take away as WebKit does when it suspends a page: whatever this page waits
 * for or holds ends with an `AbortError`. The locks of its Workers stay.
 */
export class SuspendableLocks implements Locks {
  private readonly open = new Set<(error: Error) => void>()

  request<T>(name: string, options: LockOptions, use: (lock: Lock | null) => T): Promise<Awaited<T>> {
    const waiting = new AbortController()
    return new Promise<Awaited<T>>((resolve, reject) => {
      let lose = (_: Error): void => {}
      const end = (error: Error): void => {
        waiting.abort(error)
        lose(error)
        reject(error)
      }
      this.open.add(end)
      // The lock is free as soon as this page loses it, whatever `use` still waits for.
      const using = (lock: Lock | null): Promise<unknown> => Promise.race([use(lock), new Promise<never>((_, fail) => (lose = fail))])
      const signal = options.ifAvailable ? undefined : waiting.signal
      navigator.locks.request(name, { ...options, signal }, using).then((value) => resolve(value as Awaited<T>), reject).finally(() => this.open.delete(end))
    })
  }
  suspend(): void {
    const all = Array.from(this.open)
    this.open.clear()
    for (const end of all) end(new DOMException("the page was suspended", "AbortError"))
  }
}
