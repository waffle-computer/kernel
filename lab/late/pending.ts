/** The page's side of files and names that come when a program first wants them. */
import { Errno, newStat } from "../files/src/store.ts"
import type { Files } from "../combined/files.ts"
import type { Kernel } from "../combined/kernel/kernel.ts"
import { P, ProcState } from "../combined/kernel/layout.ts"
import type { Question } from "./questions.ts"

/** Who knows where files come from. What it throws, a program sees as `EIO`, or as the errno of a `CannotBring`. */
export interface Supplier {
  /** The contents of the pending file with this number. */
  contents?(id: number, signal: AbortSignal): Promise<Uint8Array>
  /** Puts `path` into the file system. When it returns without that, there is no such file. */
  name?(path: string, signal: AbortSignal): Promise<void>
}
export class CannotBring extends Error {
  constructor(readonly errno: number) {
    super(`cannot bring it: errno ${errno}`)
  }
}
/** Writes contents into a pending file, in some Worker. 0 or -errno. It throws when that Worker ended meanwhile. */
export type Fill = (ino: number, mark: number, bytes: Uint8Array) => Promise<number>

interface Waiter {
  readonly question: Question
  readonly pid: number
}
interface Download {
  readonly key: string
  readonly stop: AbortController
  waiting: Waiter[]
}
const FILL_TRIES = 20
const NEXT_TRY_MS = 50

export class Pending {
  private readonly downloads = new Map<string, Download>()

  constructor(
    private readonly kernel: Kernel,
    private readonly files: Files,
    private readonly supplier: Supplier,
    private readonly fill: Fill,
  ) {}

  /** A process waits for something. All that want the same share one download. */
  ask(question: Question): void {
    const key = `${question.ino}:${question.name ?? question.what}`
    const waiter = { question, pid: this.kernel.proc(question.slot, P.Pid) }
    const known = this.downloads.get(key)
    if (known) return void known.waiting.push(waiter)
    const download: Download = { key, stop: new AbortController(), waiting: [waiter] }
    this.downloads.set(key, download)
    void this.run(download, question)
  }
  private async run(download: Download, question: Question): Promise<void> {
    const errno = await this.bring(question, download.stop.signal).catch((error: unknown) => (error instanceof CannotBring ? -error.errno : -Errno.IO))
    this.forget(download)
    for (const waiter of download.waiting) if (this.files.questions.answer(waiter.question, errno)) this.kernel.wakeProcess(waiter.question.slot)
  }
  private forget(download: Download): void {
    if (this.downloads.get(download.key) === download) this.downloads.delete(download.key)
  }
  private bring({ ino, what, name }: Question, signal: AbortSignal): Promise<number> {
    return name === undefined ? this.bringContents(ino, what, signal) : this.bringName(ino, name, signal)
  }
  private async bringContents(ino: number, mark: number, signal: AbortSignal): Promise<number> {
    const { files, supplier } = this
    // They came between the program's look and its question. It looks again.
    if (files.auxOf(ino) !== mark) return 0
    if (!supplier.contents) return -Errno.IO
    const bytes = await supplier.contents(-mark, signal)
    signal.throwIfAborted()
    return this.fillAgain(ino, mark, bytes)
  }
  /** The Worker that fills the file may end half way. The file is still pending then, so another one can begin anew. */
  private async fillAgain(ino: number, mark: number, bytes: Uint8Array): Promise<number> {
    for (let tries = 1; ; tries++) {
      try {
        return await this.fill(ino, mark, bytes)
      } catch (error) {
        if (tries === FILL_TRIES) throw error
        await new Promise((resolve) => setTimeout(resolve, NEXT_TRY_MS))
      }
    }
  }
  private async bringName(dir: number, name: string, signal: AbortSignal): Promise<number> {
    const { files, supplier } = this
    const above = files.pathOf(dir)
    if (typeof above === "number" || !supplier.name) return -Errno.NOENT
    await supplier.name(`${above === "/" ? "" : above}/${name}`, signal)
    return files.stat(dir, name, false, newStat())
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
    const { slot } = question
    const state: ProcState = kernel.proc(slot, P.State)
    const lives = (state === ProcState.Running || state === ProcState.Ready) && kernel.proc(slot, P.Pid) === pid && kernel.proc(slot, P.Kill) === 0
    return lives && files.questions.isOpen(question)
  }
  get running(): number {
    return this.downloads.size
  }
  stop(): void {
    for (const { stop } of this.downloads.values()) stop.abort()
    this.downloads.clear()
  }
}
