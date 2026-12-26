/** The site's databases, as far as the kernel uses them. They go when the site's data is cleared, and so do all connections to them. */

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
  private readonly listeners = new Set<() => void>()
  constructor(
    private readonly database: Database,
    private readonly answer: (run: () => void) => void,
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
        request.error = transaction.error = failure("AbortError", "the connection was closed")
        request.onerror?.()
        return transaction.onabort?.()
      }
      request.result = this.database.get(name)?.get(key)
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
  private databases = new Map<string, Database>()
  private readonly connections = new Map<Connection, string>()
  /** What waits for the end of a clear. */
  private waiting: (() => void)[] | undefined
  constructor(private readonly post: Post) {}

  /** What `indexedDB` is for one page or Worker. */
  factoryOf(client: string): Pick<IDBFactory, "open" | "databases"> {
    const open = (name: string): Request => {
      const request = new Request()
      const answer = (): void => this.post(client, () => this.connect(client, name, request))
      if (this.waiting) this.waiting.push(answer)
      else answer()
      return request
    }
    /** In a clear they are gone already. */
    const databases = (): Promise<IDBDatabaseInfo[]> =>
      new Promise((resolve) =>
        this.post(client, () => resolve(Array.from(this.databases.keys(), (name) => ({ name })))),
      )
    return { open, databases } as unknown as Pick<IDBFactory, "open" | "databases">
  }
  private connect(client: string, name: string, request: Request): void {
    const known = this.databases.get(name)
    const database = known ?? new Map()
    this.databases.set(name, database)
    const connection = new Connection(database, (run) => this.post(client, run))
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
    this.databases = new Map()
    for (const [connection, client] of this.connections) {
      if (connection.isOver) continue
      connection.isOver = true
      this.post(client, () => connection.hasEnded())
    }
    this.connections.clear()
  }
  endClear(): void {
    const { waiting = [] } = this
    this.waiting = undefined
    for (const answer of waiting) answer()
  }
}
