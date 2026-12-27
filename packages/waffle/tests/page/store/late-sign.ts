/** A browser with too much to do: this page's first question for the site's sign gets its answer late. */
import { SITE_SIGN } from "../../../store/disk/site-sign.ts"

/** What whoever opens a database uses of its request. */
class LateRequest {
  result: IDBDatabase | undefined
  error: DOMException | null = null
  onsuccess = (): void => {}
  onerror = (): void => {}
  onupgradeneeded = (): void => {}
  /** Has the answers of a real one from now on. */
  follow(request: IDBOpenDBRequest): void {
    request.onupgradeneeded = () => {
      this.result = request.result
      this.onupgradeneeded()
    }
    request.onsuccess = () => {
      this.result = request.result
      this.onsuccess()
    }
    request.onerror = () => {
      this.error = request.error
      this.onerror()
    }
  }
}
export interface HeldSign {
  /** `performance.now()` when the page asked for it. */
  readonly askedAt: number | undefined
  /** Lets the browser answer. */
  show(): void
}
/** Holds the page's next question for the sign. Its disk Worker is answered as ever. */
export function holdSign(): HeldSign {
  let askedAt: number | undefined
  const open = indexedDB.open.bind(indexedDB)
  const late = new LateRequest()
  indexedDB.open = (name, version) => {
    if (name !== SITE_SIGN) return open(name, version)
    indexedDB.open = open
    askedAt = performance.now()
    return late as unknown as IDBOpenDBRequest
  }
  return {
    get askedAt() {
      return askedAt
    },
    show: () => late.follow(open(SITE_SIGN)),
  }
}
