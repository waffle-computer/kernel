/**
 * How a disk Worker finds out that the site's data was cleared. No browser tells the holder of an open file, but all of them end
 * the connections to databases at the same moment. They also do so when only their process for storage starts again. Then the
 * same text is still in the database. After a clear there is none, or a new page has made another one.
 *
 * The Worker looks here before it asks for the site's folder. If anybody asks for that after a clear, and the open file from
 * before is closed only then, some versions of Chromium (159 is one) refuse the site's files to all pages until the browser is
 * started again. The Worker looks itself, because its page can be busy.
 */
import { answerOf } from "../database.ts"
import { patiently } from "../patience.ts"

/** A clear can end the look at a start, and then the next one works at once. A page whose databases always fail starts this much later. */
const FIRST_LOOK_MS = 500
/** A clear can take seconds. If nothing is known by then, databases are what fails. */
const LOOK_MOST_MS = 20_000

/** A connection to a database that goes with the site's files. */
export interface SignBook {
  /** What tells this site's data from that after a clear. Fails once the browser has ended the connection. */
  read(): Promise<unknown>
  close(): void
}
export type OpenBook = () => Promise<SignBook>

/** A database of its own with a random text in it. */
export const SITE_SIGN = "site-sign"
export type Databases = Pick<IDBFactory, "open">
/** Makes it where there is none. */
export function openSign(databases: Databases): Promise<IDBDatabase> {
  const opening = databases.open(SITE_SIGN)
  opening.onupgradeneeded = () =>
    void opening.result.createObjectStore(SITE_SIGN).put(crypto.randomUUID(), SITE_SIGN)
  return answerOf(opening)
}
const bookIn =
  (databases: Databases): OpenBook =>
  async () => {
    const database = await openSign(databases)
    return {
      read: async () =>
        answerOf(database.transaction(SITE_SIGN).objectStore(SITE_SIGN).get(SITE_SIGN)),
      close: () => database.close(),
    }
  }

export class SiteSign {
  /** Nothing can be found out here any more, so the folder has to tell. */
  private isBlind = false
  private looking: Promise<boolean> | undefined
  /** `text` is what `book` said before the volume's file was opened, so that no clear can come between. */
  constructor(
    private readonly open: OpenBook,
    private book: SignBook,
    private readonly text: unknown,
    private readonly mostMs = LOOK_MOST_MS,
  ) {}
  /** Nothing where there are no databases, or where they always fail. */
  static async find(databases: Databases = globalThis.indexedDB): Promise<SiteSign | undefined> {
    const open = bookIn(databases)
    const found = await readWithin(FIRST_LOOK_MS, open)
    return found && new SiteSign(open, found.book, found.text)
  }

  /** Nothing was cleared and nothing has started again, as of some moment after the call. False if that can't be said. */
  async isUnbroken(): Promise<boolean> {
    if (this.isBlind) return false
    const reading = this.book.read().then(
      (text) => text === this.text,
      () => false,
    )
    const isSame = await within(this.mostMs, reading)
    this.isBlind ||= isSame === undefined
    return isSame ?? false
  }
  /** False once the site's data was cleared, as of some moment after the call. */
  async isKept(): Promise<boolean> {
    if ((await this.isUnbroken()) || this.isBlind) return true
    return (this.looking ??= this.lookAgain())
  }
  private async lookAgain(): Promise<boolean> {
    const found = await readWithin(this.mostMs, this.open)
    this.looking = undefined
    this.isBlind = found === undefined
    if (!found) return true
    this.book.close()
    this.book = found.book
    return found.text === this.text
  }
}
interface Found {
  readonly book: SignBook
  readonly text: unknown
}
async function readBook(open: OpenBook): Promise<Found> {
  const book = await open()
  try {
    return { book, text: await book.read() }
  } catch (error) {
    book.close()
    throw error
  }
}
const readWithin = (limitMs: number, open: OpenBook): Promise<Found | undefined> =>
  within(
    limitMs,
    patiently(() => readBook(open), { limitMs }),
  )
/** Nothing if it fails, or if the browser gives no answer at all. */
async function within<T>(limitMs: number, work: Promise<T>): Promise<T | undefined> {
  const late = Promise.withResolvers<undefined>()
  const timer = setTimeout(late.resolve, limitMs)
  try {
    return await Promise.race([work, late.promise])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}
