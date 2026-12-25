/**
 * How a disk Worker finds out that the site's data was cleared. No browser tells the holder of an open file, but all of them end
 * the connections to databases at the same moment. They also do so when only their process for storage starts again. Then the
 * same text is still in the database. After a clear there is none, or a new page has made another one.
 *
 * The Worker looks here before it asks for the site's folder. If anybody asks for that after a clear, and the open file from
 * before is closed only then, some versions of Chromium (159 is one) refuse the site's files to all pages until the browser is
 * started again. The Worker looks itself, because its page can be busy.
 */
import { answerOf, readKey } from "../database.ts"
import { patiently } from "../patience.ts"

/** A clear can end the look at a start, and then the next one works at once. A page whose databases always fail starts this much later. */
const FIRST_LOOK_MS = 500
/** A clear can take seconds. If nothing is known by then, databases are what fails. */
const CLEAR_MOST_MS = 20_000

/** What tells this site's data from that after a clear. */
export interface Sign {
  /** Random. */
  readonly text: string
  /** `Date.now()` when it was made. */
  readonly madeAt: number
}
/**
 * How long this sign is not to be trusted yet, or 0. A clear deletes the databases first. Whoever starts before it is over makes a new
 * sign beside the old file, and in Chromium the end of the clear takes both away without ending a connection.
 */
export const youthLeft = ({ madeAt }: Pick<Sign, "madeAt">): number =>
  Math.min(Math.max(0, madeAt + CLEAR_MOST_MS - Date.now()), CLEAR_MOST_MS)

/** A connection to a database that goes with the site's files. */
export interface SignBook {
  /** Fails once the browser has ended the connection. */
  read(): Promise<Sign | undefined>
  close(): void
}
export type OpenBook = () => Promise<SignBook>

/** A database of its own. */
export const SITE_SIGN = "site-sign"
export type Databases = Pick<IDBFactory, "open">
/** Makes it where there is none. */
export function openSign(databases: Databases): Promise<IDBDatabase> {
  const opening = databases.open(SITE_SIGN)
  opening.onupgradeneeded = () => {
    const sign: Sign = { text: crypto.randomUUID(), madeAt: Date.now() }
    opening.result.createObjectStore(SITE_SIGN).put(sign, SITE_SIGN)
  }
  return answerOf(opening)
}
export const readSign = async (database: IDBDatabase): Promise<Sign> =>
  (await readKey(database, SITE_SIGN, SITE_SIGN)) as Sign
const bookIn =
  (databases: Databases): OpenBook =>
  async () => {
    const database = await openSign(databases)
    return { read: () => readSign(database), close: () => database.close() }
  }

export class SiteSign {
  /** Nothing can be found out here any more, so the folder has to tell. */
  private isBlind = false
  /** The sign was old enough when this connection was opened. */
  private isOld: boolean
  private looking: Promise<boolean> | undefined
  /** `sign` is what `book` said before the volume's file was opened, so that no clear can come between. */
  constructor(
    private readonly open: OpenBook,
    private book: SignBook,
    private readonly sign: Sign,
    private readonly mostMs = CLEAR_MOST_MS,
  ) {
    this.isOld = youthLeft(sign) === 0
  }
  /** Nothing where there are no databases, or where they always fail. */
  static async find(databases: Databases = globalThis.indexedDB): Promise<SiteSign | undefined> {
    const open = bookIn(databases)
    const found = await readWithin(FIRST_LOOK_MS, open)
    return found?.sign && new SiteSign(open, found.book, found.sign)
  }

  /** Nothing was cleared and nothing has started again, as of some moment after the call. False if that can't be said. */
  async isUnbroken(): Promise<boolean> {
    if (this.isBlind || !this.isOld) return false
    const reading = this.book.read().then(
      (sign) => sign?.text === this.sign.text,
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
    const isOld = youthLeft(this.sign) === 0
    const found = await readWithin(this.mostMs, this.open)
    this.looking = undefined
    this.isBlind = found === undefined
    if (!found) return true
    this.book.close()
    this.book = found.book
    this.isOld = isOld
    return found.sign?.text === this.sign.text
  }
}
interface Found {
  readonly book: SignBook
  readonly sign: Sign | undefined
}
async function readBook(open: OpenBook): Promise<Found> {
  const book = await open()
  try {
    return { book, sign: await book.read() }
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
