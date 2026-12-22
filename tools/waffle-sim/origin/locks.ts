import { OriginTaskKind, realmTasks, type OriginTasks } from "./tasks.ts"

/**
 * An in-memory Web Locks manager for Bun, which has none. It models what the lifetime-lock proof
 * and workspace presence depend on: exclusive and shared modes over FIFO queues, `ifAvailable`,
 * `steal`, `signal`, `query()` with client ids, a client's exit, which drops its queued requests
 * and releases its holds, and WebKit's suspension of a page, which rejects every request of the
 * page with `AbortError` and releases its holds while the page lives on. Every answer, a grant or
 * the null of `ifAvailable`, runs its callback in a later task of the client. A granted lock is
 * held from the grant on, while its callback still waits for that task. What a client asks for
 * and lets go of takes effect when `OriginTasks.relay` brings it here, and the client hears of a
 * snapshot, a theft or its suspension when `relay` brings that back.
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

type Snapshot = { readonly held: LockState[]; readonly pending: LockState[] }

const abortError = (message: string) => new DOMException(message, "AbortError")

/** Why no browser takes a request with these options, whatever the state of the lock. */
function unsupported({ mode, ifAvailable, steal, signal }: Options): string | undefined {
  if (steal && ifAvailable) return "`steal` and `ifAvailable` cannot be used together"
  if (steal && (mode ?? "exclusive") !== "exclusive") return "`steal` needs an exclusive lock"
  if (signal && (steal || ifAvailable))
    return "`signal` cannot be used with `steal` or `ifAvailable`"
  return undefined
}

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
  /** Requests the manager rejects, as a browser may refuse one. */
  refuse: (name: string) => boolean = () => false
  /** Hears of each `ifAvailable` request that got no lock, and whom it found holding or waiting for it. */
  onUnavailable: ((name: string, client: string, other: string) => void) | undefined
  /** Hears of each lock that a live client is done with, before anybody else can get it. */
  onLetGo: ((name: string, client: string) => void) | undefined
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
      query: () => this.as(client, () => this.query()),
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
      const problem = unsupported(opts)
      if (problem) return reject(new DOMException(problem, "NotSupportedError"))
      if (this.refuse(name)) return reject(new DOMException("refused", "InvalidStateError"))
      const { signal } = opts
      if (signal?.aborted) return reject(signal.reason)
      signal?.addEventListener("abort", () => this.withdraw(entry, signal.reason), { once: true })
      this.call(client, () => {
        if (opts.steal) return this.steal(entry)
        if (opts.ifAvailable && !this.isFree(entry)) return this.turnAway(entry)
        this.admit(entry)
      })
    })
  }

  query(): Promise<Snapshot> {
    this.queries++
    if (this.queryFailures > 0) {
      this.queryFailures--
      return Promise.reject(new DOMException("query refused", "InvalidStateError"))
    }
    const { client } = this
    const before = this.beforeSnapshot
    this.beforeSnapshot = undefined
    const { promise, resolve, reject } = Promise.withResolvers<Snapshot>()
    const ask = () =>
      this.call(client, () => {
        const snapshot = this.snapshot()
        this.tell(client, () => resolve(snapshot))
      })
    Promise.resolve(before?.()).then(ask, reject)
    return promise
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
   * again: call the returned function then, or at once if `relay` holds the news back until then.
   */
  suspend(client: string): () => void {
    const gone = abortError("Promise was rejected because the browsing context is going away")
    const dropped = this.dropQueued(client).concat(this.holds(client))
    for (const entry of dropped) this.release(entry)
    this.advance()
    return () => {
      for (const entry of dropped) this.tell(client, () => entry.reject(gone))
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

  /** Something `client` did reaches the lock manager. */
  private call(client: string, effect: () => void): void {
    this.tasks.relay(client, effect, OriginTaskKind.LockCall)
  }

  /** `client` hears of something the lock manager did. */
  private tell(client: string, hear: () => void): void {
    this.tasks.relay(client, hear, OriginTaskKind.LockReply)
  }

  private snapshot(): Snapshot {
    const info = (entry: Entry): LockState => ({
      name: entry.name,
      mode: entry.mode,
      clientId: entry.client,
    })
    return {
      held: Array.from(this.granted.values()).flat().map(info),
      pending: Array.from(this.queues.values()).flat().map(info),
    }
  }

  private admit(entry: Entry): void {
    if (this.isFree(entry)) return this.grant(entry)
    this.queue(entry.name).push(entry)
    notify(this.queueWatchers, entry.name)
  }

  private turnAway(entry: Entry): void {
    const [other] = this.holders(entry.name).concat(this.queue(entry.name))
    this.onUnavailable?.(entry.name, entry.client, other!.client)
    this.post(entry, () => this.settle(entry, null))
  }

  /** Whether `entry` can have its lock at once: nobody is in its way, and nobody came before it. */
  private isFree(entry: Entry): boolean {
    return !this.queue(entry.name).length && this.grantable(entry)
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
    for (const holder of holders)
      this.tell(holder.client, () => holder.reject(abortError("lock stolen")))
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
    this.call(entry.client, () => this.dequeue(entry))
  }

  private dequeue(entry: Entry): void {
    const queue = this.queue(entry.name)
    const index = queue.indexOf(entry)
    if (index < 0) return
    queue.splice(index, 1)
    this.abandoned.push(entry.name)
    this.next(entry.name)
  }

  private grant(entry: Entry): void {
    this.granted.set(entry.name, this.holders(entry.name).concat(entry))
    this.post(entry, () => {
      if (!this.holders(entry.name).includes(entry)) return
      if (entry.answer === Answer.Cancelled) return this.letGo(entry)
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
      if (lock) this.letGo(entry)
      entry.reject(error)
      return
    }
    Promise.resolve(result).then(
      (value) => {
        if (lock) this.letGo(entry)
        entry.resolve(value)
      },
      (error: unknown) => {
        if (lock) this.letGo(entry)
        entry.reject(error)
      },
    )
  }

  /** The client is done with a lock it held. */
  private letGo(entry: Entry): void {
    this.onLetGo?.(entry.name, entry.client)
    this.call(entry.client, () => this.release(entry))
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
