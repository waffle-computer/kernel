import { Head, type Sizes as StoreSizes } from "../../../../kernel/tables/store.ts"
import { Errno } from "../../../../kernel/tables/files.ts"
import { Recorder } from "../../../store/recorder.ts"
import { FixedCheck } from "./checks.ts"
import { live, STARTED_AT } from "./day.ts"
import { lastStep } from "./recorded.ts"
import { fails } from "./referee.ts"
import { RefusingFile } from "./refusing-file.ts"
import { cutPower, Told } from "./told.ts"

/** The volume promises programs room for all pages in memory, and with so many that is more than their next save needs. */
const SIZES: StoreSizes = { inodes: 256, dentries: 512, handles: 8, pages: 1024 }
/** Of the files that use the room up before the page has no time. */
const PAGES = 200
/** What the browser said about the file counts for so long, from when it was asked. */
const TRUSTED_MS = 1000
/** How often a program looks whether its sync is answered. */
const LOOK_MS = 1
/** A sync that is not answered by then waits for the browser. */
const PATIENCE_MS = 100
/** After each save before the page gets busy. By then the last answer is not new any more, but the next question is not due either. */
const REST_MS = 70
interface Round {
  /** Of each file that is saved while the page has no time. */
  readonly pages: number
  /** Between two of these saves. */
  readonly pauseMs: number
}
/** The first one ends when the answer is too old, and the second one when the room is used up. */
const ROUNDS: readonly Round[] = [
  { pages: 1, pauseMs: 100 },
  { pages: PAGES, pauseMs: 0 },
]

/** In WebKit the browser answers a Worker, and lets its file grow, only while the page has time. */
class AskingFile extends RefusingFile {
  /** Questions without an answer, while the page has no time. */
  private waiting: (() => void)[] | undefined
  /** When the last question was asked that has an answer. Opening the file is the first one. */
  private askedAt = STARTED_AT
  /** The Worker would have stopped there until the page has time. */
  hasGrown = false

  get answerMs(): number {
    return performance.now() - this.askedAt
  }
  pageIsBusy(): void {
    this.waiting = []
  }
  pageHasTime(): void {
    const { waiting = [] } = this
    this.waiting = undefined
    for (const answer of waiting) answer()
  }
  override async isCurrent(): Promise<boolean> {
    const askedAt = performance.now()
    const { waiting } = this
    if (waiting) await new Promise<void>((resolve) => void waiting.push(resolve))
    this.askedAt = askedAt
    return super.isCurrent()
  }
  override write(from: Uint8Array, options: { at: number }): number {
    return this.noting(() => super.write(from, options))
  }
  override truncate(size: number): void {
    this.noting(() => super.truncate(size))
  }
  private noting<T>(work: () => T): T {
    const before = this.getSize()
    const result = work()
    this.hasGrown ||= this.waiting !== undefined && this.getSize() > before
    return result
  }
}

/**
 * The file has to grow, and the page has no time. Programs save as long as there is room and the last answer about the file is
 * new enough. After that they wait, and nobody hears of a full disk. All that was called saved is there after a power cut.
 */
export async function pageWithoutTime(): Promise<void> {
  for (const round of ROUNDS) await busyRound(round)
}
async function busyRound({ pages, pauseMs }: Round): Promise<void> {
  const medium = new Recorder()
  const told = new Told()
  const file = new AskingFile(medium)
  let busyFrom = 0
  await live(file, SIZES, function* ({ store, disk }) {
    /** False when nobody has answered after a while. */
    const isSaved = function* (): Generator<number, boolean> {
      const { ticket } = store.save()
      if (ticket === undefined) fails(FixedCheck.SAVED, "a busy page does not wait for the save")
      let ms = 0
      for (; Atomics.load(store.w, Head.SYNC_DONE) - ticket < 0 && ms < PATIENCE_MS; ms += LOOK_MS)
        yield LOOK_MS
      if (file.hasGrown) fails(FixedCheck.SOON, "the disk Worker waits for the page")
      if (ms >= PATIENCE_MS) return false
      const errno = store.saved(ticket)
      if (errno !== 0) fails(FixedCheck.ROOM, "a program cannot save", `${errno}`)
      if (file.answerMs > TRUSTED_MS + LOOK_MS)
        fails(FixedCheck.TRUST, "a sync is answered on an old answer", `${file.answerMs} ms`)
      told.saved(lastStep(medium))
      return true
    }
    let made = 0
    let hasAsked = false
    // While nobody may add anything, a call asks with a sync and sleeps until the answer. Here it ends, and the sleep comes after it.
    store.onSync = () => {
      hasAsked = true
      return -Errno.AGAIN
    }
    /** False if the call still sleeps. */
    const isAdded = function* (count: number): Generator<number, boolean> {
      const put = (): boolean => told.put(store, `/${made}`, made, count)
      made++
      hasAsked = false
      if (put()) return true
      if (hasAsked && !(yield* isSaved())) return false
      if (!hasAsked || !put())
        fails(FixedCheck.ROOM, "a program hears of a full disk", `file ${made}`)
      return true
    }
    while ((yield* isAdded(PAGES)) && !disk.isTight) {
      if (!(yield* isSaved())) fails(FixedCheck.SOON, "a save waits although the page has time")
      yield REST_MS
    }
    busyFrom = lastStep(medium)
    file.pageIsBusy()
    let saves = 0
    while (yield* isSaved()) {
      saves++
      yield pauseMs
      if (!(yield* isAdded(pages))) break
    }
    if (saves === 0) fails(FixedCheck.SOON, "nothing is saved although there is room")
    file.pageHasTime()
    if (!(yield* isSaved()) || !(yield* isAdded(PAGES)) || !(yield* isSaved()))
      fails(FixedCheck.SOON, "a program still waits when the page has time")
  })
  cutPower(medium, SIZES, told, { from: busyFrom })
}
