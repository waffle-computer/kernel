/**
 * Which file is the volume. The record is in IndexedDB, which a clear of the site's data empties together with the files,
 * and which says so to every tab that has it open. It also says when WebKit's storage process was started again.
 */
export interface VolumeRecord {
  /** Random, so that a tab from before a clear can never open or make the file of one from after it. */
  readonly file: string
  /** Its first commit is on disk. Until then a missing or half-made file is a new volume and not a damaged one. */
  readonly made: boolean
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

  find(volume: string): Promise<VolumeRecord | undefined> {
    return done(this.db.transaction(STORE).objectStore(STORE).get(volume)) as Promise<VolumeRecord | undefined>
  }
  /** The volume's record. If two tabs make it at once, both get the same one. */
  async findOrMake(volume: string): Promise<VolumeRecord> {
    const transaction = this.db.transaction(STORE, "readwrite")
    const store = transaction.objectStore(STORE)
    const known = (await done(store.get(volume))) as VolumeRecord | undefined
    if (known) return known
    const made: VolumeRecord = { file: `volume-${crypto.randomUUID()}`, made: false }
    store.put(made, volume)
    await finished(transaction)
    return made
  }
  async markMade(volume: string, record: VolumeRecord): Promise<void> {
    if (record.made) return
    const transaction = this.db.transaction(STORE, "readwrite")
    transaction.objectStore(STORE).put({ ...record, made: true } satisfies VolumeRecord, volume)
    await finished(transaction)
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
