import { LIMIT_MS, patiently, within } from "./patience.ts"

/** What a request to a database gives, or its error. */
export const answerOf = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error)
  })
/** Settled once the browser is done with it. */
export const finished = (transaction: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    transaction.oncomplete = () => resolve()
    transaction.onabort = () => reject(transaction.error)
  })
/**
 * What is under this key, or nothing. The transaction is over by then, because a Worker may go to sleep right after this, and one that
 * it still had open would keep everybody else from writing there until it wakes up. Fails once the browser has ended the connection.
 */
export async function readKey(database: IDBDatabase, store: string, key: string): Promise<unknown> {
  const transaction = database.transaction(store)
  const reading = transaction.objectStore(store).get(key)
  // The browser would end it too, but then this takes a quarter longer.
  transaction.commit()
  // Firefox never says how a transaction ends that was begun while it ended the connection, only that this is over.
  const ended = Promise.withResolvers<never>()
  database.addEventListener("close", ended.reject)
  try {
    await Promise.race([finished(transaction), ended.promise])
  } finally {
    database.removeEventListener("close", ended.reject)
  }
  return reading.result
}

/** What this needs of `indexedDB`. */
export type Databases = Pick<IDBFactory, "open" | "databases">
/** In the moment in which Chromium 159 ends the connections, it never answers. */
const MOMENT_MS = 5
/** A browser that has said nothing by then is asked once more. */
const ASK_AGAIN_MS = 250
/**
 * Whether the site still has this database. Whoever has lost a connection asks this before opening it again, because an `open` would make
 * it anew. When a page is left while a clear is under way and its disk Worker waits for such an `open`, Chromium 159 doesn't open that
 * database for anybody any more. Fails if there is no answer in time.
 */
export async function isThere(
  name: string,
  limitMs = LIMIT_MS,
  databases: Pick<Databases, "databases"> = indexedDB,
): Promise<boolean> {
  const first = Promise.withResolvers<boolean>()
  const ask = async (): Promise<boolean> => {
    const asking = databases.databases().then((all) => all.some((one) => one.name === name))
    // A slow answer still counts when the next question is out.
    asking.then(first.resolve, () => {})
    const answer = await within(ASK_AGAIN_MS, Promise.race([asking, first.promise]))
    if (answer === undefined) throw new Error(`the browser doesn't say whether it has "${name}"`)
    return answer
  }
  await new Promise((resolve) => setTimeout(resolve, MOMENT_MS))
  return patiently(ask, { limitMs })
}
