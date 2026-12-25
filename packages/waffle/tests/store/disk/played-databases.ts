/** What the browser has for the one database with the site's sign. It answers when the test lets it. */
export class PlayedDatabases {
  /** What is in the database, or nothing while there is none. */
  text: unknown
  /** So many requests fail. */
  failures = 0
  opens = 0
  /** Requests wait for this. */
  ready: Promise<void> = Promise.resolve()
  private readonly connections = new Set<{ onclose: () => void }>()
  get connected(): number {
    return this.connections.size
  }
  get open(): IDBFactory["open"] {
    return () => {
      this.opens++
      return this.request(() => this.connect()) as IDBOpenDBRequest
    }
  }
  /** Ends all connections, as the browser does when its storage starts again, and in a clear. */
  ends(): void {
    const ended = Array.from(this.connections)
    this.connections.clear()
    for (const connection of ended) connection.onclose()
  }
  clears(): void {
    this.text = undefined
    this.ends()
  }
  private request<T>(work: () => T): IDBRequest<T> {
    const request = {
      result: undefined as T,
      error: new DOMException("not now", "UnknownError"),
      onsuccess: () => {},
      onerror: () => {},
      onupgradeneeded: () => {},
    }
    void this.ready.then(() => {
      if (this.failures-- > 0) return request.onerror()
      request.result = work()
      if (this.text === undefined) request.onupgradeneeded()
      request.onsuccess()
    })
    return request as unknown as IDBRequest<T>
  }
  private connect(): IDBDatabase {
    const store = {
      put: (text: unknown) => void (this.text = text),
      get: () => this.request(() => this.text),
    }
    const connection = {
      onclose: () => {},
      close: () => void this.connections.delete(connection),
      createObjectStore: () => store,
      transaction: () => {
        if (this.connections.has(connection)) return { objectStore: () => store }
        throw new DOMException("the connection has ended", "InvalidStateError")
      },
    }
    this.connections.add(connection)
    return connection as unknown as IDBDatabase
  }
}
