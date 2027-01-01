/** The page's side of files and names that come when a program first wants them. */
import { Errno, newStat } from "../tables/files.ts"
import type { Tables } from "../tables/readers.ts"
import { unlessTold } from "../core.ts"
import type { PageFiles } from "../page/page-files.ts"
import type { Question } from "../worker/task/questions.ts"
import { unlessAborted } from "./aborts.ts"
import { hexOf } from "./source.ts"
import { type Waiter, Waiting } from "./waiting.ts"
import { ownBytes } from "../../core/own-bytes.ts"

/** Who knows where files come from. What it throws, a program sees as `EIO`, or as the errno of a `CannotBring`. */
export interface Supplier {
  /**
   * The contents that `source` stands for. Whether they are the right ones is the supplier's business. Nothing when it has put them
   * into the file itself, which `handle` keeps open meanwhile.
   */
  contents?(
    source: Int32Array,
    signal: AbortSignal,
    handle: number,
  ): Promise<Uint8Array | undefined>
  /** Puts `path` into the file system. When it returns without that, there is no such file. */
  name?(path: string, signal: AbortSignal): Promise<void>
  /** The page calls it now and then. */
  look?(): void
}
export class CannotBring extends Error {
  constructor(readonly errno: number) {
    super(`cannot bring it: errno ${errno}`)
  }
}
/** Programs learn nothing from `EAGAIN`, which only says that they have to look again. */
const errnoOf = (error: unknown): number =>
  error instanceof CannotBring && error.errno !== Errno.AGAIN ? -error.errno : -Errno.IO
/** Writes contents into a pending file, in some Worker. 0 or -errno. It throws when that Worker ended meanwhile. */
export type Fill = (
  ino: number,
  source: Int32Array,
  bytes: Uint8Array,
  signal?: AbortSignal,
) => Promise<number>

/** What this needs of the page's files. */
type LateFiles = Pick<PageFiles, "patient" | "hold" | "close" | "fstat" | "identityOf" | "inRust">
interface Download {
  readonly key: string
  /** The row of the file, or of the directory. */
  readonly ino: number
  readonly stop: AbortController
  /** Resolved when somebody else has put the contents there. */
  readonly filled: PromiseWithResolvers<undefined>
  /** Keeps the file, as long as its contents are on the way. */
  handle: number
  /** Whoever has it open without a name still waits for its contents. */
  hadName: boolean
  /**
   * Its supplier has answered, somebody else was faster, or it was stopped. Except after an answer the supplier can still be working,
   * but this download takes nothing from it any more.
   */
  isAnswered: boolean
  waiting: Waiter[]
}
/** Contents that the caller has already, and the download that wants them. */
interface Given {
  readonly bytes?: Uint8Array
  readonly download?: Download
}
/** For longer than the longest pause before the page starts another Worker. */
const FILL_TRIES = 240
const NEXT_TRY_MS = 50
const NO_HANDLE = 0
const HERE = "."

/** They go to a Worker, and a message takes all of a buffer along, also what is around these bytes. */
export const cut = (bytes: Uint8Array): Uint8Array =>
  bytes.byteLength === bytes.buffer.byteLength ? bytes : ownBytes(bytes)

export class Pending {
  private readonly downloads = new Map<string, Download>()
  /** Downloads, and those that were stopped but still hold their file. */
  running = 0
  private isStopped = false
  private readonly waiting: Waiting

  constructor(
    kernel: Pick<Tables, "proc">,
    private readonly files: LateFiles,
    private readonly supplier: Supplier,
    private readonly fill: Fill,
  ) {
    this.waiting = new Waiting(kernel, files.inRust.questions)
  }

  /** A process waits for something. All that want the same share one download. */
  ask(question: Question): void {
    // A Worker that is being ended may still ask, but nobody waits there for the answer.
    if (this.isStopped) return
    const key = `${question.what}:${question.source ? hexOf(question.source) : question.name}`
    const waiter = this.waiting.of(question)
    const known = this.downloads.get(key)
    if (known) return void known.waiting.push(waiter)
    const download: Download = {
      key,
      ino: question.ino,
      stop: new AbortController(),
      filled: Promise.withResolvers(),
      handle: NO_HANDLE,
      hadName: false,
      isAnswered: false,
      waiting: [waiter],
    }
    this.downloads.set(key, download)
    this.run(download, question).catch(unlessTold)
  }
  private async run(download: Download, question: Question): Promise<void> {
    this.running++
    const errno = await this.bring(question, download).catch(errnoOf)
    this.running--
    this.settle(download, errno)
  }
  private settle(download: Download, errno: number): void {
    this.forget(download)
    for (const waiter of download.waiting.splice(0)) this.waiting.answer(waiter, errno)
  }
  private forget(download: Download): void {
    if (this.downloads.get(download.key) === download) this.downloads.delete(download.key)
  }
  private async bring({ ino, what, name, source }: Question, download: Download): Promise<number> {
    if (source) return this.bringContents(ino, source, download.stop.signal, { download })
    return name === undefined ? -Errno.IO : this.bringName(ino, what, name, download)
  }
  /** Fills one file. The page calls it too, for the first file of a program that it has just loaded, or with `bytes` that it has. */
  async bringContents(
    ino: number,
    source: Int32Array,
    signal: AbortSignal,
    { bytes, download }: Given = {},
  ): Promise<number> {
    const { files } = this
    const handle = await files.patient(() => {
      signal.throwIfAborted()
      return files.hold(ino, source)
    })
    // They came between the program's look and its question, or the file has another row now. It looks again.
    if (handle <= 0) return handle
    if (download) download.handle = handle
    let result: number
    let closed: number
    try {
      if (download) download.hadName = await this.hasName(handle)
      const found = bytes ?? (await this.wait(source, signal, handle, download))
      result = found
        ? await this.fillAgain(ino, source, cut(found), signal)
        : await this.whetherFilled(handle)
      if (found && result === 0) this.tellFilled(ino)
    } finally {
      if (download) download.handle = NO_HANDLE
      closed = await files.patient(() => files.close(handle))
    }
    return result === 0 ? closed : result
  }
  private async wait(
    source: Int32Array,
    signal: AbortSignal,
    handle: number,
    download: Download | undefined,
  ): Promise<Uint8Array | undefined> {
    const { supplier } = this
    signal.throwIfAborted()
    if (!supplier.contents) throw new CannotBring(Errno.IO)
    const contents = supplier.contents(source, signal, handle)
    // Nobody may want the file any more, and the supplier need not listen. The signal can live as long as the page.
    if (!download) return unlessAborted(contents, signal)
    try {
      return await unlessAborted(Promise.race([contents, download.filled.promise]), signal)
    } finally {
      download.isAnswered = true
    }
  }
  private async hasName(handle: number): Promise<boolean> {
    const { files } = this
    const stat = newStat()
    return (await files.patient(() => files.fstat(handle, stat))) === 0 && stat.nlink > 0
  }
  /** Whoever was to put the contents there may have done nothing. */
  private async whetherFilled(handle: number): Promise<number> {
    const { files } = this
    const stat = newStat()
    const errno = await files.patient(() => files.fstat(handle, stat))
    if (errno < 0) return errno
    return stat.aux === 0 ? 0 : -Errno.IO
  }
  /** The file has its contents, whoever else was to bring them. */
  private tellFilled(ino: number): void {
    for (const download of this.downloads.values())
      if (download.ino === ino) download.filled.resolve(undefined)
  }
  /** The Worker that fills the file may end half way. The file is still pending then, so another one can begin anew. */
  private async fillAgain(
    ino: number,
    source: Int32Array,
    bytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<number> {
    for (let tries = 1; ; tries++) {
      try {
        return await this.fill(ino, source, bytes, signal)
      } catch (error) {
        if (tries === FILL_TRIES || signal.aborted || this.isStopped) throw error
        await new Promise((resolve) => setTimeout(resolve, NEXT_TRY_MS))
      }
    }
  }
  private async bringName(
    dir: number,
    number: number,
    name: string,
    download: Download,
  ): Promise<number> {
    const { files, supplier } = this
    // The directory has left memory, and its row belongs to another one. The program looks again, and asks with the new row.
    const isAnother = (): boolean => files.identityOf(dir) !== number
    if (isAnother()) return 0
    const above = await this.placeOf(dir)
    if (isAnother()) return 0
    if (typeof above === "number") return above
    if (!supplier.name) return -Errno.NOENT
    const path = `${above === "/" ? "" : above}/${name}`
    try {
      await supplier.name(path, download.stop.signal)
    } finally {
      download.isAnswered = true
    }
    return files.patient(() => files.inRust.isThere(path))
  }
  /** Where the directory with this row is now, or a negative errno. */
  private async placeOf(row: number): Promise<string | number> {
    const { files } = this
    let place = ""
    const errno = await files.patient(() => {
      const now = files.inRust.placeOf(HERE, { from: row })
      if (typeof now === "number") return now
      place = now
      return 0
    })
    return errno < 0 ? errno : place
  }

  /**
   * Stop downloads that nobody waits for any more, or whose file has changed. The page calls it now and then. A program that a signal
   * has woken can find its file filled before the page hears of that, and waits no more. So an answered download comes to its end.
   */
  look(): void {
    this.supplier.look?.()
    this.waiting.answerAgain()
    for (const download of Array.from(this.downloads.values())) {
      download.waiting = download.waiting.filter((waiter) => this.waiting.has(waiter))
      if (download.isAnswered) continue
      if (download.waiting.length === 0) this.drop(download)
      // The end of the runtime can come in between, and ends the download too.
      else void this.lookAtFile(download).catch(() => {})
    }
  }
  /** Those who still wait look again. */
  private drop(download: Download): void {
    this.settle(download, 0)
    download.stop.abort()
  }
  /** Somebody may have emptied the file, or taken its last name away. Another one can have that name by now. */
  private async lookAtFile(download: Download): Promise<void> {
    const { files } = this
    const stat = newStat()
    const errno = await files.patient(() =>
      download.handle === NO_HANDLE ? -Errno.BADF : files.fstat(download.handle, stat),
    )
    if (errno < 0 || download.isAnswered) return
    const isEmptied = stat.aux === 0 && stat.size === 0
    const hasLostName = download.hadName && stat.nlink === 0
    if (isEmptied || hasLostName) return this.drop(download)
    if (stat.aux === 0) download.filled.resolve(undefined)
  }
  stop(): void {
    this.isStopped = true
    for (const { stop } of this.downloads.values()) stop.abort()
    this.downloads.clear()
  }
}
