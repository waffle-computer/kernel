/**
 * Which file is the volume. The record is in IndexedDB, which a clear of the site's data empties together with the files,
 * and which says so to every tab that has it open. It also says when WebKit's storage process was started again.
 */
export interface VolumeRecord {
  /** Random, so that a tab from before a clear can never open or make the file of one from after it. */
  readonly file: string
}
const DATABASE = "volumes"
const STORE = "volumes"

const done = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
const finished = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  })

/** What a tab and its disk Worker need of the records. */
export type RecordBook = Pick<Records, "find" | "findOrMake" | "forget" | "close">

export class Records {
  private constructor(private readonly db: IDBDatabase) {}

  /** `onLost` is called when the browser ends the connection: after a clear, or after a restart. `find` tells which. */
  static async open(onLost: () => void): Promise<Records> {
    const request = indexedDB.open(DATABASE)
    request.onupgradeneeded = () => void request.result.createObjectStore(STORE)
    const db = await done(request)
    db.onclose = onLost
    return new Records(db)
  }

  /** Fails, and does not throw, when the browser has ended the connection. */
  async find(volume: string): Promise<VolumeRecord | undefined> {
    const known: unknown = await done(this.db.transaction(STORE).objectStore(STORE).get(volume))
    return known as VolumeRecord | undefined
  }
  /** The volume's record. If two tabs make it at once, both get the same one. */
  async findOrMake(volume: string): Promise<VolumeRecord> {
    const transaction = this.db.transaction(STORE, "readwrite")
    const store = transaction.objectStore(STORE)
    const known = (await done(store.get(volume))) as VolumeRecord | undefined
    if (known) return known
    const made: VolumeRecord = { file: `volume-${crypto.randomUUID()}` }
    store.put(made, volume)
    await finished(transaction)
    return made
  }
  /** The volume's file is gone. The next tab makes one with another name, because the old name can stay blocked. */
  async forget(volume: string, record: VolumeRecord): Promise<void> {
    const transaction = this.db.transaction(STORE, "readwrite")
    const store = transaction.objectStore(STORE)
    const known = (await done(store.get(volume))) as VolumeRecord | undefined
    if (known?.file === record.file) store.delete(volume)
    await finished(transaction)
  }
  close(): void {
    this.db.close()
  }
}
