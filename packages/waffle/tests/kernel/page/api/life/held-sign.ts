/** The site's databases as they are on a computer that has too much to do: they answer nobody for a while. */
import { openSign, readSign, type Sign, SITE_SIGN } from "../../../../../store/disk/site-sign.ts"

/** Made so long ago that no clear from then can still be under way. */
const OLD: Sign = { text: "from before", madeAt: 0 }
function storeIn({ result, transaction }: IDBOpenDBRequest): IDBObjectStore {
  if (!result.objectStoreNames.contains(SITE_SIGN)) return result.createObjectStore(SITE_SIGN)
  return transaction!.objectStore(SITE_SIGN)
}
/**
 * From now on whoever opens the site's sign waits, until the answer of this is called. The browser opens a database for nobody else while
 * somebody gives it a new version. The answer resolves when all who have waited were answered.
 */
export async function holdSign(): Promise<() => Promise<void>> {
  let isHeld = true
  const holding = Promise.withResolvers<void>()
  const over = Promise.withResolvers<void>()
  // Any later version than the last one.
  const opening = indexedDB.open(SITE_SIGN, Date.now())
  opening.onupgradeneeded = () => {
    const store = storeIn(opening)
    store.put(OLD, SITE_SIGN)
    // It ends as soon as nobody asks it for anything.
    const goOn = (): void => {
      if (isHeld) store.get(SITE_SIGN).onsuccess = goOn
    }
    goOn()
    holding.resolve()
  }
  opening.onsuccess = () => {
    opening.result.close()
    over.resolve()
  }
  opening.onerror = () => {
    holding.reject(opening.error)
    over.reject(opening.error)
  }
  await holding.promise
  return async () => {
    isHeld = false
    await over.promise
    // The browser answers in the order in which it was asked.
    const last = await openSign(indexedDB)
    await readSign(last)
    last.close()
  }
}
