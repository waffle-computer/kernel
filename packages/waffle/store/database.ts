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
