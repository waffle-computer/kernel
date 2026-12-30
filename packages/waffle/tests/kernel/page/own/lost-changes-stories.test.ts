/** Many pages of one site, in random order: each loss is told once, and nothing else is. */
import { afterAll, afterEach, expect, setSystemTime, test } from "bun:test"
import type { ChangesLost } from "../../../../kernel/page/disk-errors.ts"
import { FailingFile, Unflushed } from "../../../store/failing-file.ts"
import { FileState } from "../../../../kernel/tables/store.ts"
import { chooseForFile } from "../../scene.ts"
import { isInVolume, type Page, Site } from "./played-pages.ts"

await chooseForFile(afterAll)

const NOON = Date.UTC(2026, 11, 25, 12)
const DAY_MS = 86_400_000
const STEPS = 150
/** The clock can be set, also back. */
const TICKS = [0, 1, 40, 5000, DAY_MS, -DAY_MS, -3] as const
/** A save needs no more flushes than this. */
const FLUSHES = 3
/** Why a disk ends, see `Page.endDisk`. */
const ENDS = [FileState.OPEN, FileState.CHANGED, FileState.BROKEN]
/** For `Open.awaySince`: nobody comes back to a page whose disk has failed. */
const NEVER = -1
afterEach(() => void setSystemTime())

function randomFrom(seed: number): (end: number) => number {
  let state = seed
  return (end) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) >>> 0
    return (state >>> 16) % end
  }
}
interface Open {
  readonly page: Page
  /** Something isn't on the disk that the page or its programs have changed. */
  isUnsaved: boolean
  /** How often somebody had saved when it gave its file away. */
  awaySince: number
  /** When it wrote its last note then. */
  notedAt: number
}
class Story {
  private readonly random: (end: number) => number
  private readonly site = new Site()
  private readonly file = new FailingFile()
  private readonly pages: Page[] = []
  /** Has the volume's file. */
  private holder: Open | undefined
  /** Hidden ones that have given it away. */
  private readonly away: Open[] = []
  /** What the browser will tell to a page. */
  private news: (() => void)[] = []
  private readonly losses: number[] = []
  private readonly times = new Set<number>()
  private saves = 0
  private changes = 0
  private now = NOON

  constructor(seed: number) {
    this.random = randomFrom(seed)
  }
  async run(): Promise<void> {
    for (let step = 0; step < STEPS; step++) {
      this.tick()
      await this.step()
      if (this.random(3) === 0) this.bringNews()
      await Bun.sleep(0)
    }
    this.bringNews()
    for (const open of this.away.splice(0)) await this.close(open)
    if (this.holder) await this.close(this.holder)
    await this.open()
    this.pages.at(-1)!.changes.look()
    await Bun.sleep(0)
  }
  /** When the pages were closed whose changes are lost, and when those were that somebody was told of. */
  get outcome(): { lost: number[]; told: number[] } {
    const told = this.pages.flatMap((page) =>
      (page.told as ChangesLost[]).map(({ until }) => until),
    )
    const sorted = (times: readonly number[]) => times.toSorted((a, b) => a - b)
    return { lost: sorted(this.losses), told: sorted(told) }
  }

  private tick(): void {
    this.now += TICKS[this.random(TICKS.length)]!
    setSystemTime(this.now)
  }
  private async step(): Promise<void> {
    const { holder, random } = this
    if (this.away.length > 0 && random(4) === 0) return this.stepOf(this.takeAway())
    if (!holder) return this.open()
    const what = random(11)
    if (what < 4) return this.change(holder)
    if (what < 6) return this.save(holder)
    if (what < 7) return this.giveAway(holder)
    if (what < 8) return this.leaveAndReturn(holder)
    if (what < 9) return this.close(holder)
    if (what < 10) return this.fail(holder)
    return this.crash(holder)
  }
  /** A hidden page is closed, the browser ends it, or somebody looks at it again. */
  private async stepOf(open: Open): Promise<void> {
    if (this.random(3) === 0) return this.endHidden(open)
    const canReturn = !this.holder && open.awaySince === this.saves
    if (!canReturn || this.random(3) === 0) return this.close(open)
    if (this.random(3) === 0) return this.closeWhileOpening(open)
    open.page.takeBack()
    open.page.changes.back()
    open.page.changes.reopened()
    this.holder = open
  }
  /** It hears nothing of that. */
  private endHidden(open: Open): Promise<void> {
    if (open.isUnsaved) this.losses.push(open.notedAt)
    return this.end(open)
  }
  private takeAway(): Open {
    return this.away.splice(this.random(this.away.length), 1)[0]!
  }

  private async open(): Promise<void> {
    const page = await this.site.begin({ file: this.file })
    this.pages.push(page)
    const open: Open = { page, isUnsaved: false, awaySince: 0, notedAt: 0 }
    this.holder = open
    // A start changes files too, and the next one would do it again.
    page.change(`/${this.changes++}`)
    if (this.random(2) === 0) this.save(open)
    page.changes.started()
    if (this.random(2) === 0) page.changes.look()
  }
  private change(open: Open): void {
    open.page.change(`/${this.changes++}`)
    open.isUnsaved = true
  }
  private save(open: Open): void {
    open.page.save()
    open.isUnsaved = false
    this.saves++
  }
  private giveAway(open: Open): void {
    open.page.changes.look()
    open.notedAt = this.leave(open.page)
    open.page.giveAway()
    if (this.random(2) === 0) open.notedAt = this.leave(open.page)
    open.awaySince = this.saves
    this.away.push(open)
    this.holder = undefined
  }
  private leaveAndReturn({ page }: Open): void {
    this.leave(page)
    page.changes.back()
    page.changes.reopened()
  }
  /** Each other page hears of it, sooner or later. */
  private leave(page: Page): number {
    while (this.times.has(this.now)) this.now++
    this.times.add(this.now)
    setSystemTime(this.now)
    page.changes.leaveNote()
    const others = this.away.concat(this.holder ?? []).filter((other) => other.page !== page)
    const keys = Array.from(this.site.storage.entries.keys())
    const tell = ({ page }: Open) => keys.forEach((key) => page.hear(key))
    this.news = this.news.concat(others.map((other) => () => tell(other)))
    return this.now
  }
  /** The browser may end the page before it has taken its last note away. */
  private leaveAgain(page: Page): number {
    const { storage } = this.site
    if (this.random(2) === 0) storage.refused = ["removeItem"]
    const at = this.leave(page)
    storage.refused = []
    return at
  }
  private bringNews(): void {
    for (const bring of this.news.splice(0)) bring()
  }
  private async close(open: Open): Promise<void> {
    const at = this.leave(open.page)
    if (open === this.holder && this.random(4) === 0) return this.endWithDisk(open)
    // The disk Worker may still finish, also after its page.
    if (open === this.holder && this.random(3) === 0) this.save(open)
    const last = this.random(2) === 0 ? this.leaveAgain(open.page) : at
    if (open.isUnsaved) this.losses.push(last)
    await this.end(open)
  }
  /** The disk ends in the last save. Only a page that has some more time tells its app, and then nobody else has to. */
  private async endWithDisk(open: Open): Promise<void> {
    const { page } = open
    page.endDisk(ENDS[this.random(ENDS.length)])
    const isTold = this.random(3) === 0
    const last = isTold ? this.leave(page) : this.leaveAgain(page)
    if (isTold) page.tellApp()
    if (open.isUnsaved && !isTold) this.losses.push(last)
    await this.end(open)
  }
  /** Somebody has come back only for a moment. The browser is still opening the file then, and that may be in time for one more save. */
  private async closeWhileOpening(open: Open): Promise<void> {
    const { page } = open
    page.changes.back()
    page.giveAway(this.random(2) === 0 ? FileState.RETURNING : FileState.LEAVING)
    const last = this.leave(page)
    if (this.random(2) === 0) this.save(open)
    if (open.isUnsaved) this.losses.push(last)
    await this.end(open)
  }
  /** One of a save's flushes fails for good, and the page is closed. Whether the disk has that save shows when somebody opens the volume. */
  private async fail(open: Open): Promise<void> {
    const { page } = open
    const last = `/${this.changes}`
    this.change(open)
    this.prepare(page)
    this.file.failSoon(Object.values(Unflushed)[this.random(2)]!, this.random(FLUSHES))
    const isSaved = page.trySave()
    this.file.works()
    open.isUnsaved = !isInVolume(this.file, last)
    // What comes after such a save is lost in any case. Nothing can be added any more.
    if (!isSaved && this.random(4) === 0) {
      page.remove(last)
      open.isUnsaved = true
    }
    this.saves++
    // Once somebody else has saved something, nobody can tell any more whether a commit was there. So only a page whose last change is
    // in none can wait for that.
    if (page.hasUncommitted && this.random(2) === 0) {
      this.giveAway(open)
      open.awaySince = NEVER
      return
    }
    if (this.random(2) === 0) page.giveAway()
    this.holder = undefined
    await this.close(open)
  }
  /** What has changed may be on no list any more when the flush fails, and in no commit yet. */
  private prepare(page: Page): void {
    const how = this.random(4)
    if (how === 0) page.writeAhead()
    if (how === 1) {
      this.file.isDiskFull = true
      page.trySave()
      this.file.isDiskFull = false
    }
    if (this.random(2) === 0) expect(page.isStillMine()).toBe(true)
  }
  /** No note says what this one had. Those that it has read must not get lost. */
  private crash(open: Open): Promise<void> {
    return this.end(open)
  }
  private async end(open: Open): Promise<void> {
    if (open === this.holder) this.holder = undefined
    await open.page.end()
  }
}

test.each(Array.from({ length: 40 }, (_, i) => i + 1))("a story, seed %p", async (seed) => {
  const story = new Story(seed)
  await story.run()
  const { lost, told } = story.outcome
  expect(lost.length).toBeGreaterThan(0)
  expect(told).toEqual(lost)
})
