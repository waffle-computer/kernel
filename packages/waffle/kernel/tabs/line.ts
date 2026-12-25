/** A disk Worker's place in line for its volume. It waits for the lock, makes sure that the file is still the site's, and opens it. */
import { SiteCleared, VolumeFile, openUnlessCleared } from "../../store/disk/disk-file.ts"
import { holdVolume } from "../../store/disk/disk-watch.ts"
import { type SignBook, SiteSign } from "../../store/disk/site-sign.ts"
import type { GiveBack } from "../../store/disk/web-locks.ts"
import { explained } from "../page/disk-trouble.ts"
import type { LineUp } from "./news.ts"
import { LIMIT_MS, patiently } from "../../store/patience.ts"
import { type RecordBook, Records } from "./record.ts"

/** What it needs of the browser. A test plays it. */
export interface LineBrowser<F> {
  openRecords(): Promise<RecordBook>
  holdVolume(volume: string, signal: AbortSignal): Promise<GiveBack>
  openFile(name: string, sign: SiteSign): Promise<F>
}
const BROWSER: LineBrowser<VolumeFile> = {
  openRecords: () => Records.open(() => undefined),
  holdVolume,
  openFile: async (name, sign) => VolumeFile.open(name, await VolumeFile.root(), undefined, sign),
}
export interface Opened<F> {
  readonly file: F
  /** `Date.now()` when the lock came, and when the file was open. */
  readonly lockAt: number
  readonly openAt: number
}

export class Line<F = VolumeFile> {
  /** Resolves when the lock is free for others. */
  giveBack: GiveBack = async () => {}
  /** Whether this tab is in line, and what a tab that left it waits for. */
  private isWanted = true
  private wanted = Promise.withResolvers<void>()
  private waiting = new AbortController()

  private constructor(
    private readonly at: LineUp,
    private readonly browser: LineBrowser<F>,
    private readonly limitMs = LIMIT_MS,
  ) {}
  static at(line: LineUp): Line {
    return new Line(line, BROWSER)
  }
  /** `limitMs`: how long a browser that fails is asked again. */
  static with<F>(line: LineUp, browser: LineBrowser<F>, limitMs?: number): Line<F> {
    return new Line(line, browser, limitMs)
  }

  /** The first time. `onLock` is called when only the file is missing. What goes wrong is told for a person, or it is `SiteCleared`. */
  async open(onLock: () => void): Promise<Opened<F>> {
    try {
      return await this.openOnce(onLock)
    } catch (error) {
      throw explained(error, this.at.file)
    }
  }
  private async openOnce(onLock: () => void): Promise<Opened<F>> {
    // Opened while there is time: it takes far longer than the look.
    const { limitMs } = this
    const records = await patiently(() => this.browser.openRecords(), { limitMs })
    await this.takeTurn(records)
    const lockAt = Date.now()
    onLock()
    const file = await this.openFile(this.signIn(records))
    return { file, lockAt, openAt: Date.now() }
  }
  /** The volume's record goes with the site's files, and names one that no other volume ever has. */
  private signIn(known: RecordBook): SiteSign {
    const { volume, file, madeAt } = this.at
    const bookOf = (records: RecordBook): SignBook => ({
      async read() {
        const record = await records.find(volume)
        return record && { text: record.file, madeAt: record.madeAt }
      },
      close: () => records.close(),
    })
    const open = async (): Promise<SignBook> => bookOf(await this.browser.openRecords())
    return new SiteSign(open, bookOf(known), { text: file, madeAt })
  }
  /**
   * Wait behind the leading tab. The record comes before the file: after a clear, a look for the old file would make some
   * versions of Chromium delete a new tab's files.
   */
  async takeTurn(known?: RecordBook): Promise<void> {
    this.giveBack = await this.holdLock()
    if (await this.isOurs(known)) return
    await this.giveBack()
    throw new SiteCleared()
  }
  /** The browser takes the lock back however this Worker ends. */
  private async holdLock(): Promise<GiveBack> {
    for (;;) {
      while (!this.isWanted) await this.wanted.promise
      this.waiting = new AbortController()
      try {
        return await this.browser.holdVolume(this.at.volume, this.waiting.signal)
      } catch (error) {
        if ((error as Error).name !== "AbortError") throw error
      }
    }
  }
  /** Whether the volume still has this file. A connection from before a clear or a restart has ended. A new one tells how things are now. */
  private async isOurs(known: RecordBook | undefined): Promise<boolean> {
    const { volume, file } = this.at
    const found = await known?.find(volume).catch(() => undefined)
    if (found) return found.file === file
    const look = async (): Promise<boolean> => {
      const records = await this.browser.openRecords()
      try {
        return (await records.find(volume))?.file === file
      } finally {
        records.close()
      }
    }
    return patiently(look, { limitMs: this.limitMs })
  }
  /**
   * A tab that just ended may hold the file longer than its lock, in Firefox for seconds on a busy machine. Nobody else can take
   * it now. But not for ever: after a clear, Chromium 159 can refuse a file for good.
   */
  private openFile(sign: SiteSign): Promise<F> {
    const open = (): Promise<F> => this.browser.openFile(this.at.file, sign)
    return patiently(() => openUnlessCleared(open, { sign: Promise.resolve(sign) }), {
      limitMs: this.limitMs,
      isAnswer: (error) => error instanceof SiteCleared,
    })
  }

  withdraw(): void {
    this.isWanted = false
    this.wanted = Promise.withResolvers()
    this.waiting.abort()
  }
  back(): void {
    this.isWanted = true
    this.wanted.resolve()
  }
}
