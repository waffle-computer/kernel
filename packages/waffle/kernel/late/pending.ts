/** The page's side of files and names that come when a program first wants them. */
import {
  StoreErrno as Errno,
  newStat,
  ROOT_INO,
  type Files,
  type Kernel,
  P,
  ProcState,
  type Question,
  type QuestionsInRust,
} from "../core.ts"
import { hexOf } from "./source.ts"

/** Who knows where files come from. What it throws, a program sees as `EIO`, or as the errno of a `CannotBring`. */
export interface Supplier {
  /** The contents that `source` stands for. Whether they are the right ones is the supplier's business. */
  contents?(source: Int32Array, signal: AbortSignal): Promise<Uint8Array>
  /** Puts `path` into the file system. When it returns without that, there is no such file. */
  name?(path: string, signal: AbortSignal): Promise<void>
}
export class CannotBring extends Error {
  constructor(readonly errno: number) {
    super(`cannot bring it: errno ${errno}`)
  }
}
/** Writes contents into a pending file, in some Worker. 0 or -errno. It throws when that Worker ended meanwhile. */
export type Fill = (ino: number, source: Int32Array, bytes: Uint8Array) => Promise<number>

interface Waiter {
  readonly question: Question
  readonly pid: number
}
interface Download {
  readonly key: string
  readonly stop: AbortController
  waiting: Waiter[]
}
/** It fails when nobody wants the file any more, also when the supplier does not listen. */
const aborted = (signal: AbortSignal): Promise<never> =>
  new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason as Error)))
/** For longer than the longest pause before the page starts another Worker. */
const FILL_TRIES = 240
const NEXT_TRY_MS = 50

export class Pending {
  private readonly downloads = new Map<string, Download>()
  /** Downloads, and those that were stopped but still hold their file. */
  running = 0
  private isStopped = false

  constructor(
    private readonly kernel: Kernel,
    private readonly files: Files,
    private readonly supplier: Supplier,
    private readonly fill: Fill,
    /** The same tables through the core in Rust, in a system that has it. */
    private readonly inRust?: QuestionsInRust | undefined,
  ) {}

  /** A process waits for something. All that want the same share one download. */
  ask(question: Question): void {
    // A Worker that is being ended may still ask, but nobody waits there for the answer.
    if (this.isStopped) return
    const key = `${question.what}:${question.source ? hexOf(question.source) : question.name}`
    const waiter = { question, pid: this.kernel.proc(question.slot, P.Pid) }
    const known = this.downloads.get(key)
    if (known) return void known.waiting.push(waiter)
    const download: Download = { key, stop: new AbortController(), waiting: [waiter] }
    this.downloads.set(key, download)
    void this.run(download, question)
  }
  private async run(download: Download, question: Question): Promise<void> {
    this.running++
    const errno = await this.bring(question, download.stop.signal).catch((error: unknown) =>
      error instanceof CannotBring ? -error.errno : -Errno.IO,
    )
    this.running--
    this.forget(download)
    for (const { question } of download.waiting) this.answer(question, errno)
  }
  private answer(question: Question, errno: number): void {
    if (this.inRust?.answer(question, errno) !== undefined) return
    if (this.files.questions.answer(question, errno)) this.kernel.wakeProcess(question.slot)
  }
  private forget(download: Download): void {
    if (this.downloads.get(download.key) === download) this.downloads.delete(download.key)
  }
  private async bring({ ino, what, name, source }: Question, signal: AbortSignal): Promise<number> {
    if (source) return this.bringContents(ino, source, signal)
    return name === undefined ? -Errno.IO : this.bringName(ino, what, name, signal)
  }
  /** Fills one file. The page calls it too, for the first file of a program that it has just loaded. */
  async bringContents(ino: number, source: Int32Array, signal: AbortSignal): Promise<number> {
    const { files, supplier } = this
    if (!supplier.contents) return -Errno.IO
    const handle = await files.patient(() => files.hold(ino, source))
    // They came between the program's look and its question, or the file has another row now. It looks again.
    if (handle <= 0) return handle
    try {
      const bytes = await Promise.race([supplier.contents(source, signal), aborted(signal)])
      return await this.fillAgain(ino, source, bytes, signal)
    } finally {
      await files.patient(() => files.close(handle))
    }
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
        return await this.fill(ino, source, bytes)
      } catch (error) {
        if (tries === FILL_TRIES || signal.aborted) throw error
        await new Promise((resolve) => setTimeout(resolve, NEXT_TRY_MS))
      }
    }
  }
  private async bringName(
    dir: number,
    number: number,
    name: string,
    signal: AbortSignal,
  ): Promise<number> {
    const { files, supplier } = this
    // The directory has left memory, and its row belongs to another one. The program looks again, and asks with the new row.
    if (files.identityOf(dir) !== number) return 0
    const above = files.pathOf(dir)
    if (typeof above === "number" || !supplier.name) return -Errno.NOENT
    const path = `${above === "/" ? "" : above}/${name}`
    await supplier.name(path, signal)
    return files.patient(() => {
      files.actFor(0, 0)
      return files.stat(ROOT_INO, path, false, newStat())
    })
  }

  /** Stop downloads that nobody waits for any more. The page calls it now and then. */
  look(): void {
    for (const download of Array.from(this.downloads.values())) {
      download.waiting = download.waiting.filter((waiter) => this.waits(waiter))
      if (download.waiting.length > 0) continue
      this.forget(download)
      download.stop.abort()
    }
  }
  private waits({ question, pid }: Waiter): boolean {
    const { kernel, files } = this
    const isOpen = this.inRust?.isOpen(question, pid)
    if (isOpen !== undefined) return isOpen
    const { slot } = question
    const state: ProcState = kernel.proc(slot, P.State)
    const lives =
      (state === ProcState.Running || state === ProcState.Ready) &&
      kernel.proc(slot, P.Pid) === pid &&
      kernel.proc(slot, P.Kill) === 0
    return lives && files.questions.isOpen(question)
  }
  stop(): void {
    this.isStopped = true
    for (const { stop } of this.downloads.values()) stop.abort()
    this.downloads.clear()
  }
}
