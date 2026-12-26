/** Saved changes that are missing are found by the tab that leads, and every tab of the workspace tells its app. */
import { afterEach, beforeEach, expect, test } from "bun:test"
import { FileState } from "../../../kernel/core.ts"
import { SavesLost } from "../../../kernel/page/disk-errors.ts"
import { DiskNews, type Lost } from "../../../kernel/tabs/news.ts"
import { type Tab, TabState } from "../../../kernel/tabs/tab.ts"
import { PlayedBrowser, type PlayedSystem, settle } from "./played-browser.ts"

const LOST: Lost = { since: Date.UTC(2026, 0, 2), isInDoubt: false }
const HANG_MS = 5000

/** One of several tabs of the same workspace. Each has its own disk Worker, and the test says whose is first in line. */
class OneTab {
  readonly errors: unknown[] = []
  readonly browser = new PlayedBrowser()
  private tab: Tab<PlayedSystem> | undefined
  constructor(lost: Lost | undefined) {
    this.browser.lost = lost
  }
  async open(onError?: (error: unknown) => void): Promise<Tab<PlayedSystem>> {
    this.tab = await this.browser.open({
      onError: (error) => {
        this.errors.push(error)
        onError?.(error)
      },
    })
    return this.tab
  }
  leads(): Promise<void> {
    this.browser.disk.isFirst()
    return this.isLeading()
  }
  isLeading = (): Promise<void> => this.until((tab) => tab.state === TabState.LEADING)
  follows = (other: OneTab): Promise<void> =>
    this.until(({ view }) => view.leader === other.tab!.id)
  hasMounted = (): Promise<void> => this.until(() => this.browser.disk.count("mount") > 0)
  hears = (count: number): Promise<void> => this.until(() => this.errors.length >= count)
  get leader(): string | undefined {
    return this.tab!.view.leader
  }
  private async until(isSo: (tab: Tab<PlayedSystem>) => boolean): Promise<void> {
    const end = performance.now() + HANG_MS
    while (!isSo(this.tab!)) {
      if (performance.now() > end) throw new Error("it never came")
      await settle()
    }
  }
}
let tabs: OneTab[]
beforeEach(() => (tabs = []))
afterEach(async () => {
  for (const { browser } of tabs) await browser.close()
})
async function open(lost?: Lost, onError?: (error: unknown) => void): Promise<OneTab> {
  const one = new OneTab(lost)
  tabs.push(one)
  await one.open(onError)
  return one
}

test.each([LOST, { since: 0, isInDoubt: false }, { ...LOST, isInDoubt: true }])(
  "every tab hears once that saved changes are missing, also one that comes later (%p)",
  async (lost) => {
    const [a, b] = [await open(lost), await open(lost)]
    await a.leads()
    await b.follows(a)
    const c = await open(lost)
    await c.follows(a)
    const told = [new SavesLost(lost.since, lost.isInDoubt)]
    expect([a.errors, b.errors, c.errors]).toEqual([told, told, told])
    // The next one finds the same in the volume.
    await a.browser.close()
    await b.leads()
    await c.follows(b)
    expect([a.errors, b.errors, c.errors]).toEqual([told, told, told])
    const d = await open(lost)
    await d.follows(b)
    expect(d.errors).toEqual(told)
  },
)
test("another loss is told again, and a volume that has none any more makes nobody tell the last one", async () => {
  const later = { since: LOST.since + 1, isInDoubt: false }
  const [a, b, c] = [await open(LOST), await open(later), await open()]
  await a.leads()
  await b.follows(a)
  await c.follows(a)
  await a.browser.close()
  await b.leads()
  await c.follows(b)
  const both = [new SavesLost(LOST.since), new SavesLost(later.since)]
  expect([b.errors, c.errors]).toEqual([both, both])
  await b.browser.close()
  await c.leads()
  const d = await open()
  await d.follows(c)
  expect([c.errors, d.errors]).toEqual([both, []])
})
test("a tab that mounts the volume once more passes on what it finds then", async () => {
  const a = await open(LOST)
  await a.leads()
  a.browser.disk.lost = undefined
  // Another tab went on with the files.
  await a.browser.system.is(FileState.CHANGED)
  await a.isLeading()
  expect(a.browser.disk.count("mount")).toBe(2)
  const b = await open()
  await b.follows(a)
  expect([a.errors, b.errors]).toEqual([[new SavesLost(LOST.since)], []])
})
test("when the first save shows that something may be missing, all tabs hear it once, also those that knew who leads and one that comes later", async () => {
  const doubt = { since: LOST.since, isInDoubt: true }
  const [a, b] = [await open(), await open()]
  await a.leads()
  await b.follows(a)
  a.browser.disk.says(DiskNews.IN_DOUBT, { lost: doubt })
  const told = [new SavesLost(doubt.since, true)]
  await b.hears(told.length)
  const c = await open()
  await c.follows(a)
  expect([a.errors, b.errors, c.errors]).toEqual([told, told, told])
})
test("a doubt that shows before the start is over is told when that tab leads", async () => {
  const doubt = { since: 0, isInDoubt: true }
  const [a, b] = [await open(), await open()]
  const start = Promise.withResolvers<void>()
  a.browser.afterMount = start.promise
  a.browser.disk.isFirst()
  await a.hasMounted()
  a.browser.disk.says(DiskNews.IN_DOUBT, { lost: doubt })
  const told = [new SavesLost(0, true)]
  await a.hears(told.length)
  expect([b.errors, b.leader]).toEqual([[], undefined])
  start.resolve()
  await a.isLeading()
  await b.follows(a)
  expect([a.errors, b.errors]).toEqual([told, told])
})
test("tabs of a volume that lacks nothing hear nothing", async () => {
  const [a, b] = [await open(), await open()]
  await a.leads()
  await b.follows(a)
  expect([a.errors, b.errors]).toEqual([[], []])
})
