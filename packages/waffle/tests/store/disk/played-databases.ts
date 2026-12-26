import { type Sign, SITE_SIGN } from "../../../store/disk/site-sign.ts"

/** Made so long ago that no clear from then can still be under way. */
export const oldSign = (text: string): Sign => ({ text, madeAt: 0 })

class Connection extends EventTarget {
  onclose = (): void => {}
}

/** What the browser has for the one database with the site's sign. It answers when the test lets it. */
export class PlayedDatabases {
  /** What is in the database, or nothing while there is none. */
  sign: Sign | undefined = oldSign("first")
  /** So many requests fail. */
  failures = 0
  opens = 0
  /** So many questions for the names get no answer at all, as in Chromium while it ends the connections. */
  lost = 0
  /** So many of them got one. */
  answered = 0
  /** So many transactions are not over. Nobody else can write as long as there is one. */
  unfinished = 0
  /** Requests wait for this. */
  ready: Promise<void> = Promise.resolve()
  private readonly connections = new Set<Connection>()
  get connected(): number {
    return this.connections.size
  }
  get open(): IDBFactory["open"] {
    return () => {
      this.opens++
      return this.request(() => this.connect()) as IDBOpenDBRequest
    }
  }
  get databases(): IDBFactory["databases"] {
    return () => {
      if (this.lost-- > 0) return new Promise(() => {})
      return this.answer(() => {
        this.answered++
        return this.sign ? [{ name: SITE_SIGN, version: 1 }] : []
      })
    }
  }
  /** Ends all connections, as the browser does when its storage starts again, and in a clear. */
  ends(): void {
    const ended = Array.from(this.connections)
    this.connections.clear()
    for (const connection of ended) {
      connection.dispatchEvent(new Event("close"))
      connection.onclose()
    }
  }
  clears(): void {
    this.sign = undefined
    this.ends()
  }
  /** Settled when `work` was done, unless the request fails. */
  private async answer<T>(work: () => T): Promise<T> {
    await this.ready
    if (this.failures-- > 0) throw new DOMException("not now", "UnknownError")
    return work()
  }
  private request<T>(work: () => T): IDBRequest<T> {
    const request = {
      result: undefined as T,
      error: undefined as unknown,
      onsuccess: () => {},
      onerror: () => {},
      onupgradeneeded: () => {},
    }
    const succeed = (result: T): void => {
      request.result = result
      if (this.sign === undefined) request.onupgradeneeded()
      request.onsuccess()
    }
    const fail = (error: unknown): void => {
      request.error = error
      request.onerror()
    }
    void this.answer(work).then(succeed, fail)
    return request as unknown as IDBRequest<T>
  }
  private connect(): IDBDatabase {
    const connection = Object.assign(new Connection(), {
      close: () => void this.connections.delete(connection),
      createObjectStore: () => ({ put: (sign: Sign) => void (this.sign = sign) }),
      transaction: () => {
        if (this.connections.has(connection)) return this.transaction()
        throw new DOMException("the connection has ended", "InvalidStateError")
      },
    })
    this.connections.add(connection)
    return connection as unknown as IDBDatabase
  }
  /** For one request. As in a browser it isn't over yet when that is answered. */
  private transaction(): IDBTransaction {
    const reading = this.request(() => this.sign)
    const transaction = {
      error: null as unknown,
      oncomplete: () => {},
      onabort: () => {},
      objectStore: () => ({ get: () => reading }),
      commit: () => {},
    }
    this.unfinished++
    const end = (tell: () => void): void => {
      this.unfinished--
      tell()
    }
    reading.onsuccess = () => void setTimeout(end, 0, () => transaction.oncomplete())
    reading.onerror = () => {
      transaction.error = reading.error
      end(() => transaction.onabort())
    }
    return transaction as unknown as IDBTransaction
  }
}
