/**
 * How a disk Worker finds out that the site's data was cleared. No browser tells the holder of an open file, but all of them end
 * the connections to databases at the same moment. They also do so when only their process for storage starts again. Then the
 * same text is still in the database. After a clear there is none, or a new page has made another one.
 *
 * The Worker looks here before it asks for the site's folder. If anybody asks for that after a clear, and the open file from
 * before is closed only then, some versions of Chromium (159 is one) refuse the site's files to all pages until the browser is
 * started again. The Worker looks itself, because its page can be busy.
 */
import { answerOf, type Databases, isThere, readKey } from "../database.ts"
import { patiently, within } from "../patience.ts"

/** A start waits this long for the first answer. A page whose databases fail or stay silent starts this much later. */
export const FIRST_LOOK_MS = 500
/** Whoever asks about the file waits so much longer for it, and then the site's folder has to tell. */
const LATE_MS = 1000
/** A clear can take seconds. If nothing is known by then, databases are what fails. */
const CLEAR_MOST_MS = 20_000

/** What a page is told, also by itself when its disk Worker can't say it any more. */
export const SITE_CLEARED = "the site's data was cleared, so this page has to be loaded again"

/** What tells this site's data from that after a clear. */
export interface Sign {
  /** Random. */
  readonly text: string
  /** `Date.now()` when it was made. */
  readonly madeAt: number
}
/**
 * For how long from `now` on this sign is not enough, or 0. A clear can delete the databases before the files. Whoever starts in
 * between makes a new sign beside the old file, and hears nothing when that goes too. So until such a clear must be over, the site's
 * folder has to tell, and whether the file is still in it.
 */
export const youthLeft = ({ madeAt }: Pick<Sign, "madeAt">, now = Date.now()): number =>
  Math.min(Math.max(0, madeAt + CLEAR_MOST_MS - now), CLEAR_MOST_MS)

/** A connection to a database that goes with the site's files. */
export interface SignBook {
  /** Fails once the browser has ended the connection. */
  read(): Promise<Sign | undefined>
  close(): void
}
/** Nothing if there is none any more. After a clear nobody may make a new one here, see `isThere`. */
export type OpenBook = () => Promise<SignBook | undefined>

/** A database of its own. */
export const SITE_SIGN = "waffle-site-sign"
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
async function bookIn(databases: Databases): Promise<SignBook> {
  const database = await openSign(databases)
  return { read: () => readSign(database), close: () => database.close() }
}

/** What a book said before the volume's file was opened, so that no clear can come between. Or later, see `wasOldAt`. */
export interface KnownSign {
  readonly book: SignBook
  readonly sign: Sign
}

export class SiteSign {
  /** Nothing can be found out here any more, so the folder has to tell. */
  private isBlind = false
  private lookingAgain: Promise<boolean | undefined> | undefined
  /**
   * There as long as the browser may still have something to say, and settled after that. It reaches only a Worker that does not sleep:
   * with the first answer, and in a clear that can't be told from other trouble here. Firefox doesn't finish that one before.
   */
  looking: Promise<void> | undefined
  private readonly finding = Promise.withResolvers<Sign>()
  /** The first sign, however late it comes. */
  readonly found = this.finding.promise
  /**
   * There while the first answer can still come, and settled after that. A busy browser can take seconds for it. One that has failed
   * once gets only `LATE_MS` more, because databases may be what never works here.
   */
  coming: Promise<void> | undefined
  private waitsUntil = 0
  private listensUntil = 0
  /** `open` is for another look, once the browser has ended the connection. */
  constructor(
    private readonly open: OpenBook,
    private known?: KnownSign,
    private readonly mostMs = CLEAR_MOST_MS,
  ) {
    if (known) this.finding.resolve(known.sign)
  }
  /**
   * Nothing where there are no databases. A start doesn't wait for ones that need long. The look goes on then, and until it has found
   * the sign nothing speaks for a clear here.
   */
  static async find(
    databases: Databases | undefined = globalThis.indexedDB,
    mostMs?: number,
  ): Promise<SiteSign | undefined> {
    if (!databases) return undefined
    const open: OpenBook = async () =>
      (await isThere(SITE_SIGN, mostMs, databases)) ? bookIn(databases) : undefined
    const sign = new SiteSign(open, undefined, mostMs)
    sign.looking = sign.lookFirst(() => bookIn(databases))
    await within(FIRST_LOOK_MS, sign.looking)
    return sign
  }
  private async lookFirst(open: OpenBook): Promise<void> {
    this.waitsUntil = performance.now() + FIRST_LOOK_MS + LATE_MS
    const over = Promise.withResolvers<void>()
    this.coming = over.promise
    const giveUp = (): void => {
      this.coming = undefined
      over.resolve()
    }
    let late: ReturnType<typeof setTimeout> | undefined
    const reading = (): Promise<Found> =>
      readBook(open).catch((error: unknown) => {
        late ??= setTimeout(giveUp, LATE_MS)
        throw error
      })
    const finding = patiently(reading, { limitMs: this.mostMs }).then(({ book, sign }) => {
      if (!book || !sign) return
      this.known = { book, sign }
      this.finding.resolve(sign)
    })
    // An answer that comes even later still counts.
    await within(this.mostMs, finding)
    clearTimeout(late)
    giveUp()
    this.waitsUntil = 0
    await this.listen()
  }
  /** Longer if somebody asks once more meanwhile. */
  private async listen(): Promise<void> {
    for (;;) {
      const leftMs = this.listensUntil - performance.now()
      if (leftMs <= 0) break
      await new Promise((resolve) => setTimeout(resolve, leftMs))
    }
    this.looking = undefined
  }

  /** Whatever a clear had left when the sign was made is gone by now. */
  get isOld(): boolean {
    return this.wasOldAt(Date.now())
  }
  /** Then nothing was cleared between that time and the moment when the sign was found, however late that came. */
  wasOldAt(ms: number): boolean {
    return this.known !== undefined && youthLeft(this.known.sign, ms) === 0
  }
  /** Whether the first answer is there. Before that `isKept` may wait for it. */
  get isFound(): boolean {
    return this.known !== undefined
  }
  /** Whether there is a sign. The first answer may be about to come. */
  private async isKnown(): Promise<boolean> {
    const leftMs = this.waitsUntil - performance.now()
    if (this.looking && leftMs > 0) await within(leftMs, this.looking)
    return this.known !== undefined
  }
  /** Nothing was cleared and nothing has started again, as of some moment after the call. False if that can't be said. */
  async isUnbroken(): Promise<boolean> {
    if (!this.known || this.isBlind) return false
    const { book, sign } = this.known
    const reading = book.read().then(
      (now) => now?.text === sign.text,
      () => false,
    )
    const isSame = await within(this.mostMs, reading)
    this.isBlind ||= isSame === undefined
    return isSame ?? false
  }
  /** False once the site's data was cleared, as of some moment after the call. */
  async isKept(): Promise<boolean> {
    const answer = await this.ask()
    if (answer !== undefined) return answer
    // Whoever asks has a reason. So a clear may have begun, and this Worker has to be there for the browser until that must be over.
    this.listensUntil = performance.now() + this.mostMs
    this.looking ??= this.listen()
    return true
  }
  /** Nothing if that can't be said. */
  private async ask(): Promise<boolean | undefined> {
    if (!(await this.isKnown())) return undefined
    if (await this.isUnbroken()) return true
    if (this.isBlind) return undefined
    return (this.lookingAgain ??= this.lookAgain(this.known!))
  }
  private async lookAgain({ book, sign }: KnownSign): Promise<boolean | undefined> {
    const found = await readWithin(this.mostMs, this.open)
    this.lookingAgain = undefined
    this.isBlind = found === undefined
    if (!found) return undefined
    if (!found.book) return false
    book.close()
    this.known = { book: found.book, sign }
    return found.sign?.text === sign.text
  }
}
interface Found {
  readonly book?: SignBook
  readonly sign?: Sign | undefined
}
async function readBook(open: OpenBook): Promise<Found> {
  const book = await open()
  if (!book) return {}
  try {
    return { book, sign: await book.read() }
  } catch (error) {
    book.close()
    throw error
  }
}
const readPatiently = (limitMs: number, open: OpenBook): Promise<Found> =>
  patiently(() => readBook(open), { limitMs })
const readWithin = (limitMs: number, open: OpenBook): Promise<Found | undefined> =>
  within(limitMs, readPatiently(limitMs, open))
