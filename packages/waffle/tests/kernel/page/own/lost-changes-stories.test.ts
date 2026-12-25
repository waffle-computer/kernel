/** Many pages of one site, in random order: each loss is told once, and nothing else is. */
import { afterEach, expect, setSystemTime, test } from "bun:test"
import type { ChangesLost } from "../../../../kernel/page/disk-errors.ts"
import { setFileState } from "../../../../store/disk/disk-hold.ts"
import { FileState } from "../../core.ts"
import { type Page, Site } from "./played-pages.ts"

const NOON = Date.UTC(2026, 11, 25, 12)
const DAY_MS = 86_400_000
const STEPS = 150
/** The clock can be set, also back. */
const TICKS = [0, 1, 40, 5000, DAY_MS, -DAY_MS, -3] as const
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
}
class Story {
  private readonly random: (end: number) => number
  private readonly site = new Site()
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
    const what = random(10)
    if (what < 4) return this.change(holder)
    if (what < 6) return this.save(holder)
    if (what < 7) return this.giveAway(holder)
    if (what < 8) return this.leaveAndReturn(holder)
    if (what < 9) return this.close(holder)
    return this.crash(holder)
  }
  /** A hidden page is closed, or somebody looks at it again. */
  private async stepOf(open: Open): Promise<void> {
    const canReturn = !this.holder && open.awaySince === this.saves
    if (!canReturn || this.random(2) === 0) return this.close(open)
    setFileState(open.page.w, FileState.OPEN)
    open.page.changes.back()
    open.page.changes.reopened()
    this.holder = open
  }
  private takeAway(): Open {
    return this.away.splice(this.random(this.away.length), 1)[0]!
  }

  private async open(): Promise<void> {
    const page = await this.site.begin()
    this.pages.push(page)
    const open: Open = { page, isUnsaved: false, awaySince: 0 }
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
    setFileState(open.page.w, FileState.CLOSED)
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
    page.changes.left()
    const others = this.away.concat(this.holder ?? []).filter((other) => other.page !== page)
    const keys = Array.from(this.site.storage.entries.keys())
    const tell = ({ page }: Open) => keys.forEach((key) => page.hear(key))
    this.news = this.news.concat(others.map((other) => () => tell(other)))
    return this.now
  }
  private bringNews(): void {
    for (const bring of this.news.splice(0)) bring()
  }
  private async close(open: Open): Promise<void> {
    const at = this.leave(open.page)
    // The disk Worker may still finish.
    if (open === this.holder && this.random(3) === 0) this.save(open)
    if (open.isUnsaved) this.losses.push(at)
    await this.end(open)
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
