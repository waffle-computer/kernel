/**
 * An in-memory Web Locks manager for Bun, which has none. It models what the lifetime-lock proof
 * and workspace presence depend on: exclusive and shared modes over FIFO queues, `ifAvailable`,
 * `steal`, `signal`, `query()` with client ids, a client's exit, which drops its queued requests
 * and releases its holds, and WebKit's suspension of a page, which rejects every request of the
 * page with `AbortError` and releases its holds while the page lives on. Grants run their callback
 * in a microtask, as a browser runs them in a later task.
 */
interface Entry {
  readonly name: string
  readonly mode: LockMode
  readonly client: string
  readonly callback: (lock: Lock | null) => unknown
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
}

interface Options {
  readonly mode?: LockMode
  readonly ifAvailable?: boolean
  readonly steal?: boolean
  readonly signal?: AbortSignal
}

/** The client id requests carry unless made inside `as`. */
export const PAGE_CLIENT = "page"

const abortError = (message: string) => new DOMException(message, "AbortError")

export class FakeLocks {
  private readonly held = new Map<string, Entry[]>()
  private readonly queues = new Map<string, Entry[]>()
  private readonly exited = new Set<string>()
  /** Requests the manager rejects, as a browser may refuse one. */
  refuse: (name: string) => boolean = () => false
  /** Runs once, at the next `query()`, before its snapshot is taken. */
  beforeSnapshot: (() => Promise<void>) | undefined
  /** `query()` calls so far. */
  queries = 0
  /** How many of the next `query()` calls reject, as a browser may reject one. */
  queryFailures = 0
  /** Client id given to requests made now; see `as`. */
  private client = PAGE_CLIENT

  /** Runs `run` with its lock requests made by `client`, as another Worker would. */
  as<T>(client: string, run: () => T): T {
    const previous = this.client
    this.client = client
    try {
      return run()
    } finally {
      this.client = previous
    }
  }

  /** A `LockManager` whose requests all come from `client`, as one page's would. */
  manager(client: string): Pick<LockManager, "request" | "query"> {
    return {
      query: () => this.query(),
      request: ((name: string, options: Options, callback: (lock: Lock | null) => unknown) =>
        this.as(client, () => this.request(name, options, callback))) as LockManager["request"],
    }
  }

  request(
    name: string,
    options: Options | ((lock: Lock | null) => unknown),
    callback?: (lock: Lock | null) => unknown,
  ): Promise<unknown> {
    const opts = typeof options === "function" ? {} : options
    const run = typeof options === "function" ? options : callback!
    const client = this.client
    const mode = opts.mode ?? "exclusive"
    return new Promise((resolve, reject) => {
      const entry: Entry = { name, mode, client, callback: run, resolve, reject }
      if (this.exited.has(client)) return
      if (this.refuse(name)) return reject(new DOMException("refused", "InvalidStateError"))
      if (opts.signal?.aborted) return reject(abortError("aborted"))
      if (opts.steal) return this.steal(entry)
      if (!this.queue(name).length && this.grantable(entry)) return this.grant(entry)
      if (opts.ifAvailable) return this.settle(entry, null)
      this.queue(name).push(entry)
      opts.signal?.addEventListener("abort", () => this.withdraw(entry), { once: true })
    })
  }

  async query(): Promise<LockManagerSnapshot> {
    this.queries++
    if (this.queryFailures > 0) {
      this.queryFailures--
      throw new DOMException("query refused", "InvalidStateError")
    }
    const before = this.beforeSnapshot
    this.beforeSnapshot = undefined
    await before?.()
    const info = (entry: Entry): LockInfo => ({
      name: entry.name,
      mode: entry.mode,
      clientId: entry.client,
    })
    const pending = Array.from(this.queues.values()).flat().map(info)
    return { held: Array.from(this.held.values()).flat().map(info), pending }
  }

  /** The client's thread ended: its queued requests vanish and its holds are released. */
  exit(client: string): void {
    this.exited.add(client)
    this.dropQueued(client)
    for (const entry of this.holds(client)) this.release(entry)
  }

  /**
   * WebKit suspends the client's page: its holds are released and its queued requests vanish at
   * once. The page sees every one of those requests reject with `AbortError` only when it runs
   * again, which the returned function stands for.
   */
  suspend(client: string): () => void {
    const gone = abortError("Promise was rejected because the browsing context is going away")
    const dropped = this.dropQueued(client).concat(this.holds(client))
    for (const entry of dropped) this.release(entry)
    return () => {
      for (const entry of dropped) entry.reject(gone)
    }
  }

  /** Every client but the one making requests now exits, as at the end of a test. */
  exitOthers(): void {
    const all = Array.from(this.queues.values())
      .flat()
      .concat(Array.from(this.held.values()).flat())
    const clients = new Set(all.map((entry) => entry.client))
    clients.delete(this.client)
    for (const client of clients) this.exit(client)
  }

  /** The client holding `name` now, if any; the first, when it is held shared. */
  holder(name: string): string | undefined {
    return this.held.get(name)?.[0]?.client
  }

  /** Locks `client` holds and requests it has queued, across every name. */
  entries(client: string): number {
    const all = Array.from(this.queues.values())
      .flat()
      .concat(Array.from(this.held.values()).flat())
    return all.filter((entry) => entry.client === client).length
  }

  /** The clients queued on `name` now, in order. */
  queued(name: string): string[] {
    return this.queue(name).map((entry) => entry.client)
  }

  private queue(name: string): Entry[] {
    let queue = this.queues.get(name)
    if (!queue) this.queues.set(name, (queue = []))
    return queue
  }

  private holders(name: string): Entry[] {
    return this.held.get(name) ?? []
  }

  private holds(client: string): Entry[] {
    return Array.from(this.held.values())
      .flat()
      .filter((entry) => entry.client === client)
  }

  /** Remove the client's queued requests, answering them. */
  private dropQueued(client: string): Entry[] {
    const dropped: Entry[] = []
    for (const [name, queue] of this.queues) {
      dropped.push(...queue.filter((entry) => entry.client === client))
      this.queues.set(
        name,
        queue.filter((entry) => entry.client !== client),
      )
    }
    return dropped
  }

  /** Exclusive needs the lock free; shared needs no exclusive holder. */
  private grantable(entry: Entry): boolean {
    const holders = this.holders(entry.name)
    if (entry.mode === "exclusive") return holders.length === 0
    return holders.every((holder) => holder.mode === "shared")
  }

  private steal(entry: Entry): void {
    const holders = this.holders(entry.name)
    this.held.delete(entry.name)
    for (const holder of holders) holder.reject(abortError("lock stolen"))
    this.grant(entry)
  }

  private withdraw(entry: Entry): void {
    const queue = this.queue(entry.name)
    const index = queue.indexOf(entry)
    if (index < 0) return
    queue.splice(index, 1)
    entry.reject(abortError("aborted"))
    this.next(entry.name)
  }

  private grant(entry: Entry): void {
    this.held.set(entry.name, this.holders(entry.name).concat(entry))
    queueMicrotask(() => {
      if (!this.holders(entry.name).includes(entry)) return
      this.settle(entry, { name: entry.name, mode: entry.mode } as Lock)
    })
  }

  /** Runs the callback and releases the lock once its result settles. */
  private settle(entry: Entry, lock: Lock | null): void {
    let result: unknown
    try {
      result = this.as(entry.client, () => entry.callback(lock))
    } catch (error) {
      if (lock) this.release(entry)
      entry.reject(error)
      return
    }
    Promise.resolve(result).then(
      (value) => {
        if (lock) this.release(entry)
        entry.resolve(value)
      },
      (error: unknown) => {
        if (lock) this.release(entry)
        entry.reject(error)
      },
    )
  }

  private release(entry: Entry): void {
    const holders = this.holders(entry.name)
    if (!holders.includes(entry)) return
    const left = holders.filter((holder) => holder !== entry)
    if (left.length) this.held.set(entry.name, left)
    else this.held.delete(entry.name)
    this.next(entry.name)
  }

  /** Grant from the head of the queue for as long as each request there is grantable. */
  private next(name: string): void {
    const queue = this.queue(name)
    while (queue.length && this.grantable(queue[0]!)) this.grant(queue.shift()!)
  }
}
