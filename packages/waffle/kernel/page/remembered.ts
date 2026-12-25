/**
 * Programs that pages of this site have vouched for. Somebody can have a copy of one in the saved volume, and a later page
 * may have another build of it, and no receipt for the old one. The copy still runs, because its hash is here.
 *
 * Only the page writes this, for its own programs and for those of its receipts. Nothing that comes out of the volume leads
 * to a row, and no program reaches the browser's databases.
 */
import { WAFFLIFY_REVISION } from "../../core/wasi/prepared-receipt.ts"
import { answerOf, finished } from "../../store/database.ts"
import { NONE } from "../core.ts"
import { hexOf, wordsOf } from "../late/source.ts"
import type { ImageEntry, SystemImage } from "../late/system-image.ts"
import { PACK_VERSION } from "../worker/packed.ts"

/** The database, and the only store in it. The site has databases of its own beside it. */
export const PROGRAMS = "waffle-programs"
/** Half of the numbers that the kernel has for programs. Those that a page brings itself need theirs first, see `Vouched`. */
export const MOST_ROWS = 512
/** Nobody waits for the database longer than this. What it says later counts from then on. */
const LATE_MS = 1000
const DAY_MS = 86_400_000
const SHA256_HEX = /^[a-f0-9]{64}$/

export interface Row {
  /** Of the whole file. This alone says which program it is, and the rest only sorts the rows. */
  readonly sha256: string
  readonly size: number
  /** For which kernel it was prepared. Another one doesn't run it. */
  readonly tool: number
  readonly version: number
  /** When a page last vouched for it, in days since 1970. */
  readonly day: number
}
type Contents = Pick<ImageEntry, "source" | "size">

/** Where the rows are. */
export interface Book {
  read(): Promise<readonly unknown[]>
  /** Changes these rows, and lets the oldest go when there are too many. */
  write(rows: readonly Row[]): Promise<void>
}
/**
 * That of the site. It is open only for a moment at a time, so a browser that clears the site's data, or starts its process for
 * storage again, takes nothing from this page but the row that it is just writing.
 */
export const siteBook: Book = {
  read: () => inPrograms((it) => answerOf(it.transaction(PROGRAMS).objectStore(PROGRAMS).getAll())),
  write: (rows) =>
    inPrograms(async (it) => {
      const transaction = it.transaction(PROGRAMS, "readwrite")
      const store = transaction.objectStore(PROGRAMS)
      for (const row of rows) store.put(row)
      // Another tab may have written some too.
      const all = (await answerOf(store.getAll())) as Row[]
      for (const { sha256 } of surplus(all)) store.delete(sha256)
      await finished(transaction)
    }),
}
async function inPrograms<T>(use: (database: IDBDatabase) => Promise<T>): Promise<T> {
  const opening = indexedDB.open(PROGRAMS)
  opening.onupgradeneeded = () =>
    void opening.result.createObjectStore(PROGRAMS, { keyPath: "sha256" satisfies keyof Row })
  const database = await answerOf(opening)
  try {
    return await use(database)
  } finally {
    database.close()
  }
}
/** First those that a page has vouched for last. */
const newestFirst = (rows: readonly Row[]): readonly Row[] =>
  rows.toSorted((one, other) => other.day - one.day)
/** The rows that are too many: those that no page has vouched for longest. */
export const surplus = (rows: readonly Row[]): readonly Row[] => newestFirst(rows).slice(MOST_ROWS)

/** Any script of the site can write into its databases. */
function isRow(value: unknown): value is Row {
  const { sha256, size, day } = (value ?? {}) as Partial<Row>
  const areNumbers = [size, day].every(Number.isSafeInteger)
  return typeof sha256 === "string" && SHA256_HEX.test(sha256) && areNumbers
}
/** A clear of the site's data ends what is under way. The volume with the copies is gone as well then. */
const isCleared = (error: unknown): boolean =>
  error instanceof DOMException && ["InvalidStateError", "AbortError"].includes(error.name)

export class Remembered {
  /** As far as this page knows. */
  private readonly rows = new Map<string, Row>()
  /** Whether the rows could be read. */
  private readonly isRead: Promise<boolean>
  /** What the page vouches for, and nobody has begun to write yet. */
  private noted: Contents[] = []

  /** Before any program starts: from here on, a Worker that finds a stranger waits for the rows, but not for long. */
  constructor(
    private readonly book: Book,
    private readonly image: Pick<SystemImage, "find" | "vouched">,
    private readonly onError: (error: unknown) => void,
    /** Of the system's end. */
    private readonly signal: AbortSignal,
  ) {
    this.isRead = this.read()
  }
  private async read(): Promise<boolean> {
    const { signal } = this
    const { vouched } = this.image
    vouched.isLooking = true
    const goOn = (): void => {
      clearTimeout(late)
      signal.removeEventListener("abort", goOn)
      vouched.isLooking = false
    }
    const late = setTimeout(goOn, LATE_MS)
    signal.addEventListener("abort", goOn)
    try {
      for (const row of newestFirst((await this.book.read()).filter(isRow))) this.learn(row)
      return true
    } catch {
      return false
    } finally {
      goOn()
    }
  }
  private learn(row: Row): void {
    this.rows.set(row.sha256, row)
    if (row.tool !== WAFFLIFY_REVISION || row.version !== PACK_VERSION) return
    const { image } = this
    const source = wordsOf(row.sha256)
    // Every Worker has the system's own programs already.
    if (image.find(source) === NONE) image.vouched.addSpare(source, row.size)
  }

  /** The page vouches for these. Nobody waits until that is written. A page with many receipts names one after the other, and they are written together. */
  note(programs: readonly Contents[]): void {
    const isFirst = this.noted.length === 0
    for (const program of programs) this.noted.push(program)
    if (!isFirst) return
    this.write().catch((error: unknown) => {
      if (!isCleared(error)) this.onError(error)
    })
  }
  private async write(): Promise<void> {
    const isRead = await this.isRead
    const programs = this.noted
    this.noted = []
    if (!isRead || this.signal.aborted) return
    const { rows } = this
    const day = Math.floor(Date.now() / DAY_MS)
    const today = programs
      .map(({ source, size }): Row => ({
        sha256: hexOf(source),
        size,
        tool: WAFFLIFY_REVISION,
        version: PACK_VERSION,
        day,
      }))
      .filter((row) => !isSame(row, rows.get(row.sha256)))
    if (today.length === 0) return
    for (const row of today) rows.set(row.sha256, row)
    await this.book.write(today)
  }
}
const isSame = (one: Row, other: Row | undefined): boolean =>
  one.day === other?.day && one.tool === other.tool && one.version === other.version
