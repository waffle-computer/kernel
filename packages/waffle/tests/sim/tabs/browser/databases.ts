/** The site's databases, as far as the kernel uses them. They go when the site's data is cleared, and so do all connections to them. */

import type { FirefoxStorage } from "./firefox.ts"

type Rows = Map<unknown, unknown>
type Database = Map<string, Rows>
type Answer = (() => void) | null

class Request {
  result: unknown
  error: unknown
  onupgradeneeded: Answer = null
  onsuccess: Answer = null
  onerror: Answer = null
}
interface Transaction {
  oncomplete: Answer
  onabort: Answer
  error: unknown
  commit(): void
  objectStore(name: string): { get(key: unknown): Request }
}
const failure = (name: string, message: string): DOMException => new DOMException(message, name)

class Connection {
  onclose: Answer = null
  isOver = false
  wasInvalidated = false
  private readonly listeners = new Set<() => void>()
  constructor(
    private readonly database: Database,
    private readonly answer: (run: () => void) => void,
    private readonly firefox: FirefoxStorage | undefined,
    private readonly onRead: () => void,
  ) {}
  createObjectStore(name: string): { put(value: unknown, key: unknown): void } {
    const rows: Rows = new Map()
    this.database.set(name, rows)
    return { put: (value, key) => void rows.set(key, value) }
  }
  addEventListener(_close: string, hear: () => void): void {
    this.listeners.add(hear)
  }
  removeEventListener(_close: string, hear: () => void): void {
    this.listeners.delete(hear)
  }
  /** The browser has ended it. */
  hasEnded(): void {
    this.onclose?.()
    for (const hear of this.listeners) hear()
  }
  transaction(): Transaction {
    if (this.isOver) throw failure("InvalidStateError", "the connection is closing")
    const transaction: Transaction = {
      oncomplete: null,
      onabort: null,
      error: undefined,
      commit: () => {},
      objectStore: (name) => ({ get: (key) => this.get(name, key, transaction) }),
    }
    return transaction
  }
  /** The transaction is over with its only question. */
  private get(name: string, key: unknown, transaction: Transaction): Request {
    const request = new Request()
    this.answer(() => {
      if (this.isOver) {
        if (this.wasInvalidated && this.firefox?.missesAnswer()) return
        request.error = transaction.error = failure("AbortError", "the connection was closed")
        request.onerror?.()
        return transaction.onabort?.()
      }
      request.result = this.database.get(name)?.get(key)
      this.onRead()
      request.onsuccess?.()
      transaction.oncomplete?.()
    })
    return request
  }
  close(): void {
    this.isOver = true
  }
}

/** Runs something in a later turn of a page or a Worker. */
type Post = (client: string, run: () => void) => void

export class SiteDatabases {
  private readonly databases = new Map<string, Database>()
  private readonly connections = new Map<Connection, string>()
  /** What waits for the end of a clear. */
  private waiting: (() => void)[] | undefined
  constructor(
    private readonly post: Post,
    private readonly firefox: FirefoxStorage | undefined,
    /** The site's sign is all that the kernel keeps in a database. */
    private readonly readsSign: (client: string) => void,
  ) {}

  /** During a Firefox clear only old transactions and close events can still reach their clients. */
  private ask(client: string, answer: () => void): void {
    if (!this.firefox) return this.post(client, answer)
    this.firefox.request((run) => this.post(client, run), answer)
  }

  /** What `indexedDB` is for one page or Worker. */
  factoryOf(client: string): Pick<IDBFactory, "open" | "databases"> {
    const open = (name: string): Request => {
      const request = new Request()
      const answer = (): void => this.ask(client, () => this.connect(client, name, request))
      if (this.firefox) this.firefox.open(client, answer)
      else if (this.waiting) this.waiting.push(answer)
      else answer()
      return request
    }
    /** Firefox waits for deletion. The other engines already see an empty list. */
    const databases = (): Promise<IDBDatabaseInfo[]> =>
      new Promise((resolve) =>
        this.ask(client, () => resolve(Array.from(this.databases.keys(), (name) => ({ name })))),
      )
    return { open, databases } as unknown as Pick<IDBFactory, "open" | "databases">
  }
  private connect(client: string, name: string, request: Request): void {
    const known = this.databases.get(name)
    const database = known ?? new Map()
    this.databases.set(name, database)
    const connection = new Connection(
      database,
      (run) => this.post(client, run),
      this.firefox,
      () => this.readsSign(client),
    )
    this.connections.set(connection, client)
    request.result = connection
    if (!known) request.onupgradeneeded?.()
    request.onsuccess?.()
  }

  get isClearing(): boolean {
    return this.waiting !== undefined
  }
  /** Each holder of a connection hears of its end at once. Until the clear is done, nobody gets another one. */
  beginClear(): void {
    this.waiting = []
    if (!this.firefox) this.databases.clear()
    for (const [connection, client] of this.connections) {
      if (connection.isOver) continue
      connection.wasInvalidated = true
      connection.close()
      this.post(client, () => connection.hasEnded())
    }
    this.connections.clear()
  }
  endClear(): void {
    if (this.firefox) this.databases.clear()
    const { waiting = [] } = this
    this.waiting = undefined
    for (const answer of waiting) answer()
  }
}
