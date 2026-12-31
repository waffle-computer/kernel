import { OriginTaskKind, realmTasks, type OriginTasks } from "./tasks.ts"

/**
 * An in-memory Web Locks manager for Bun, which has none. It models what the lifetime-lock proof
 * and workspace presence depend on: exclusive and shared modes over FIFO queues, `ifAvailable`,
 * `steal`, `signal`, `query()` with client ids, a client's exit, which drops its queued requests
 * and releases its holds, and WebKit's suspension of a page, which rejects every request of the
 * page with `AbortError` and releases its holds while the page lives on. Every answer, a grant or
 * the null of `ifAvailable`, runs its callback in a later task of the client. A granted lock is
 * held from the grant on, while its callback still waits for that task.
 */
const Answer = {
  /** Its callback has not run. */
  Waiting: "waiting",
  /** Its signal aborted first: the callback never runs. */
  Cancelled: "cancelled",
  /** Its callback started, so the signal no longer matters. */
  Given: "given",
} as const
type Answer = (typeof Answer)[keyof typeof Answer]

interface Entry {
  readonly name: string
  readonly mode: LockMode
  readonly client: string
  readonly callback: (lock: Lock | null) => unknown
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: unknown) => void
  answer: Answer
}

/** What `query()` says of a hold or a queued request. */
type LockState = Required<LockInfo>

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
  private readonly granted = new Map<string, Entry[]>()
  private readonly queues = new Map<string, Entry[]>()
  private readonly exited = new Set<string>()
  /** Names of every request so far, in order. */
  readonly requested: string[] = []
  /** Names of queued requests their signal abandoned before they were granted. */
  readonly abandoned: string[] = []
  private readonly freeWatchers = new Map<string, (() => void)[]>()
  private readonly queueWatchers = new Map<string, (() => void)[]>()
  /**
   * Whether those behind a request that is taken back, or whose client ends, are looked at then. Chromium looks at them only
   * when somebody lets go of the lock.
   */
  looksAfterWithdrawal = true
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

  constructor(private readonly tasks: OriginTasks = realmTasks) {}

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
    this.requested.push(name)
    return new Promise((resolve, reject) => {
      const entry: Entry = {
        name,
        mode,
        client,
        callback: run,
        resolve,
        reject,
        answer: Answer.Waiting,
      }
      if (this.exited.has(client)) return
      if (this.refuse(name)) return reject(new DOMException("refused", "InvalidStateError"))
      if (opts.signal?.aborted) return reject(opts.signal.reason)
      if (opts.steal) return this.steal(entry)
      const { signal } = opts
      signal?.addEventListener("abort", () => this.withdraw(entry, signal.reason), { once: true })
      if (!this.queue(name).length && this.grantable(entry)) return this.grant(entry)
      if (opts.ifAvailable) return this.post(entry, () => this.settle(entry, null))
      this.queue(name).push(entry)
      notify(this.queueWatchers, name)
    })
  }

  async query(): Promise<{ readonly held: LockState[]; readonly pending: LockState[] }> {
    this.queries++
    if (this.queryFailures > 0) {
      this.queryFailures--
      throw new DOMException("query refused", "InvalidStateError")
    }
    const before = this.beforeSnapshot
    this.beforeSnapshot = undefined
    await before?.()
    const info = (entry: Entry): LockState => ({
      name: entry.name,
      mode: entry.mode,
      clientId: entry.client,
    })
    const pending = Array.from(this.queues.values()).flat().map(info)
    return { held: Array.from(this.granted.values()).flat().map(info), pending }
  }

  /** The client's thread ended: its queued requests vanish and its holds are released. */
  exit(client: string): void {
    this.exited.add(client)
    this.dropQueued(client)
    for (const entry of this.holds(client)) this.release(entry)
    this.advance()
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
    this.advance()
    return () => {
      for (const entry of dropped) entry.reject(gone)
    }
  }

  /** Every client but the one making requests now exits, as at the end of a test. */
  exitOthers(): void {
    const all = Array.from(this.queues.values())
      .flat()
      .concat(Array.from(this.granted.values()).flat())
    const clients = new Set(all.map((entry) => entry.client))
    clients.delete(this.client)
    for (const client of clients) this.exit(client)
  }

  /** The client holding `name` now, if any; the first, when it is held shared. */
  holder(name: string): string | undefined {
    return this.granted.get(name)?.[0]?.client
  }

  /** Whether anyone holds `name`, exclusively or shared. */
  held(name: string): boolean {
    return this.holders(name).length > 0
  }

  /** Names of the locks held now, exclusively or shared. */
  heldNames(): readonly string[] {
    return Array.from(this.granted.keys())
  }

  /** Resolves once nobody holds `name` or waits for it: at once when it is free. */
  whenFree(name: string): Promise<void> {
    if (!this.held(name)) return Promise.resolve()
    return watch(this.freeWatchers, name)
  }

  /** Resolves once a request for `name` waits in its queue. */
  whenQueued(name: string): Promise<void> {
    if (this.queue(name).length) return Promise.resolve()
    return watch(this.queueWatchers, name)
  }

  /** Locks `client` holds and requests it has queued, across every name. */
  entries(client: string): number {
    const all = Array.from(this.queues.values())
      .flat()
      .concat(Array.from(this.granted.values()).flat())
    return all.filter((entry) => entry.client === client).length
  }

  /** The names `client` waits for now. */
  waitsFor(client: string): string[] {
    return Array.from(this.queues.values())
      .flat()
      .filter((entry) => entry.client === client)
      .map((entry) => entry.name)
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
    return this.granted.get(name) ?? []
  }

  private holds(client: string): Entry[] {
    return Array.from(this.granted.values())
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
    this.granted.delete(entry.name)
    // Its client hears of that in a turn of its own.
    for (const holder of holders) this.post(holder, () => holder.reject(abortError("lock stolen")))
    this.grant(entry)
  }

  /**
   * The request's signal aborted: it ends with `reason`, unless its callback already ran. A lock
   * it was granted stays held until the task that would have run the callback lets it go.
   */
  private withdraw(entry: Entry, reason: unknown): void {
    if (entry.answer !== Answer.Waiting || this.exited.has(entry.client)) return
    entry.answer = Answer.Cancelled
    entry.reject(reason)
    const queue = this.queue(entry.name)
    const index = queue.indexOf(entry)
    if (index < 0) return
    queue.splice(index, 1)
    this.abandoned.push(entry.name)
    if (this.looksAfterWithdrawal) this.next(entry.name)
  }

  private grant(entry: Entry): void {
    this.granted.set(entry.name, this.holders(entry.name).concat(entry))
    this.post(entry, () => {
      if (!this.holders(entry.name).includes(entry)) return
      if (entry.answer === Answer.Cancelled) return this.release(entry)
      this.settle(entry, { name: entry.name, mode: entry.mode } as Lock)
    })
  }

  private post(entry: Entry, run: () => void): void {
    this.tasks.post(entry.client, run, OriginTaskKind.Grant)
  }

  /** Runs the callback and releases the lock once its result settles. */
  private settle(entry: Entry, lock: Lock | null): void {
    if (entry.answer === Answer.Cancelled) return
    entry.answer = Answer.Given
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
    if (left.length) this.granted.set(entry.name, left)
    else this.granted.delete(entry.name)
    this.next(entry.name)
  }

  /** A dropped request may have been all that kept those behind it waiting. */
  private advance(): void {
    if (!this.looksAfterWithdrawal) return
    for (const name of this.queues.keys()) this.next(name)
  }

  /** Grant from the head of the queue for as long as each request there is grantable. */
  private next(name: string): void {
    const queue = this.queue(name)
    while (queue.length && this.grantable(queue[0]!)) this.grant(queue.shift()!)
    if (!this.held(name)) notify(this.freeWatchers, name)
  }
}

type Watchers = Map<string, (() => void)[]>

/** Settles at the next `notify` for `name`. */
function watch(watchers: Watchers, name: string): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>()
  watchers.set(name, (watchers.get(name) ?? []).concat(resolve))
  return promise
}

function notify(watchers: Watchers, name: string): void {
  const waiting = watchers.get(name) ?? []
  watchers.delete(name)
  for (const wake of waiting) wake()
}
