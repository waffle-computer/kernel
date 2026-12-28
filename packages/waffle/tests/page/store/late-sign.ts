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
  follow(request: IDBOpenDBRequest, release?: Promise<void>): void {
    request.onupgradeneeded = () => {
      this.result = request.result
      this.onupgradeneeded()
    }
    request.onsuccess = () => {
      this.result = request.result
      if (release) void release.then(() => this.onsuccess())
      else this.onsuccess()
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
/** The page waits to ask until show(). The Worker asks immediately and delays just the answer. */
export function holdSign(release?: Promise<void>): HeldSign {
  let askedAt: number | undefined
  const open = indexedDB.open.bind(indexedDB)
  const late = new LateRequest()
  indexedDB.open = (name, version) => {
    if (name !== SITE_SIGN) return open(name, version)
    indexedDB.open = open
    askedAt = performance.now()
    if (release) late.follow(open(name, version), release)
    return late as unknown as IDBOpenDBRequest
  }
  return {
    get askedAt() {
      return askedAt
    },
    show: () => late.follow(open(SITE_SIGN)),
  }
}
