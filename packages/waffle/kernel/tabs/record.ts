import { answerOf, finished, isThere, readKey } from "../../store/database.ts"

/**
 * Which file is the volume. The record is in IndexedDB, which a clear of the site's data empties together with the files,
 * and which says so to every tab that has it open. It also says when WebKit's storage process was started again.
 */
export interface VolumeRecord {
  /** Random, so that a tab from before a clear can never open or make the file of one from after it. */
  readonly file: string
  /** `Date.now()` when it was made, see `youthLeft`. */
  readonly madeAt: number
}
const DATABASE = "waffle-volumes"
const STORE = "volumes"

/** What a tab and its disk Worker need of the records. */
export type RecordBook = Pick<Records, "find" | "findOrMake" | "forget" | "close">

export class Records {
  private constructor(private readonly db: IDBDatabase) {}

  /** `onLost` is called when the browser ends the connection: after a clear, or after a restart. `find` tells which. */
  static async open(onLost: () => void): Promise<Records> {
    const request = indexedDB.open(DATABASE)
    request.onupgradeneeded = () => void request.result.createObjectStore(STORE)
    const db = await answerOf(request)
    db.onclose = onLost
    return new Records(db)
  }

  /** Whoever has lost its records asks this before opening them again, and doesn't make new ones in a clear. */
  static areThere = (): Promise<boolean> => isThere(DATABASE)

  /** Fails, and does not throw, when the browser has ended the connection. */
  async find(volume: string): Promise<VolumeRecord | undefined> {
    return (await readKey(this.db, STORE, volume)) as VolumeRecord | undefined
  }
  /** The volume's record. If two tabs make it at once, both get the same one. */
  async findOrMake(volume: string): Promise<VolumeRecord> {
    const transaction = this.db.transaction(STORE, "readwrite")
    const store = transaction.objectStore(STORE)
    const known = (await answerOf(store.get(volume))) as VolumeRecord | undefined
    if (known) return known
    const made: VolumeRecord = { file: `volume-${crypto.randomUUID()}`, madeAt: Date.now() }
    store.put(made, volume)
    await finished(transaction)
    return made
  }
  /** The volume's file is gone. The next tab makes one with another name, because the old name can stay blocked. */
  async forget(volume: string, record: VolumeRecord): Promise<void> {
    const transaction = this.db.transaction(STORE, "readwrite")
    const store = transaction.objectStore(STORE)
    const known = (await answerOf(store.get(volume))) as VolumeRecord | undefined
    if (known?.file === record.file) store.delete(volume)
    await finished(transaction)
  }
  close(): void {
    this.db.close()
  }
}
