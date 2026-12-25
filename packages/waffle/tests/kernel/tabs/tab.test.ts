import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import {
  DiskHold,
  failForGood,
  FileState,
  Head,
  SiteState,
  StoreErrno,
} from "../../../kernel/core.ts"
import { DiskNews } from "../../../kernel/tabs/news.ts"
import { TabState } from "../../../kernel/tabs/tab.ts"
import { siteState } from "../../../store/disk/disk-hold.ts"
import { PlayedBrowser, settle } from "./played-browser.ts"

let browser: PlayedBrowser
beforeEach(() => (browser = new PlayedBrowser()))
afterEach(() => browser.close())

const NOT_SAVED = "What this tab had not saved yet is lost"
const FULL = "not saved, because the disk was full"

test("a hidden tab leaves a note at the first change after it gave its file up, and none before", async () => {
  const tab = await browser.lead()
  tab.setHidden(true)
  await browser.system.is(FileState.CLOSED)
  expect(tab.state).toBe(TabState.AWAY)
  expect(browser.note).toBe("")
  browser.system.writes()
  browser.disk.says(DiskNews.UNSAVED, { refusal: 0 })
  await settle()
  expect(browser.note).toContain(NOT_SAVED)
  // A phone ends the page here, and the person opens it again.
  const next = await browser.open()
  expect(next.story).toEqual([`the page was loaded again. ${NOT_SAVED}`])
  // Nobody may be looking, and the page can end once more.
  expect(browser.note).toContain(NOT_SAVED)
  next.setHidden(false)
  expect(browser.note).toBe("")
})

test("the note goes when the tab has its file back", async () => {
  const tab = await browser.lead()
  tab.setHidden(true)
  await browser.system.is(FileState.CLOSED)
  browser.system.writes()
  browser.disk.says(DiskNews.UNSAVED, { refusal: 0 })
  tab.setHidden(false)
  await browser.system.is(FileState.OPEN)
  browser.disk.says(DiskNews.SAVES)
  await settle()
  expect(tab.state).toBe(TabState.LEADING)
  expect(browser.note).toBe("")
  expect(tab.story).toEqual([])
})

test("a save that the disk refuses leaves a note at once, while the file is still open", async () => {
  await browser.lead()
  browser.disk.says(DiskNews.UNSAVED, { refusal: StoreErrno.NOSPC })
  await settle()
  expect(browser.note).toContain(FULL)
  browser.disk.says(DiskNews.SAVES)
  await settle()
  expect(browser.note).toBe("")
})

test("a page that is left takes its note back if the disk has taken the last save after all", async () => {
  const tab = await browser.lead()
  browser.disk.says(DiskNews.UNSAVED, { refusal: StoreErrno.NOSPC })
  await settle()
  expect(browser.note).toContain(FULL)
  // There is room again. The page ends before it hears that the disk Worker saves.
  void browser.system.is(FileState.CLOSING)
  expect(tab.leave()).toBe(true)
  const next = await browser.open()
  expect(next.story).toEqual([])
})

test("a page that is left while the disk is too slow ends its disk Worker, leaves a note, and tells it when it is back", async () => {
  const tab = await browser.lead()
  const { disk, system } = browser
  system.writes()
  expect(tab.leave()).toBe(false)
  expect(disk.isEnded).toBe(true)
  expect(browser.note).toContain(NOT_SAVED)
  expect(tab.state).toBe(TabState.AWAY)
  expect(browser.disks).toHaveLength(1)
  // The browser had kept the page.
  tab.setHidden(false)
  browser.disk.isFirst()
  await settle()
  expect(tab.state).toBe(TabState.LEADING)
  expect(tab.story).toEqual([expect.stringContaining("the disk was too slow")])
  expect(browser.note).toBe("")
})

test("a page that is left keeps its programs when only the file is still to be closed", async () => {
  const tab = await browser.lead()
  const { system, disk } = browser
  system.writes()
  await system.is(FileState.CLOSING)
  expect(tab.state).toBe(TabState.LEADING)
  expect(tab.leave()).toBe(false)
  // A sync would write this tab's mark, and end the programs of a tab that comes back.
  expect(system.w[Head.SYNC_WANT]).toBe(0)
  expect(disk.isEnded).toBe(false)
  expect(system.isStopped).toBe(false)
  expect(browser.note).toContain(NOT_SAVED)
  await system.is(FileState.CLOSED)
  expect(tab.state).toBe(TabState.AWAY)
})

test("without room for a note, a page that is left still ends its disk Worker and tells what is lost", async () => {
  const tab = await browser.lead()
  const { disk, system } = browser
  system.writes()
  browser.hasRoomForNotes = false
  const errors = spyOn(console, "error").mockImplementation(() => {})
  expect(tab.leave()).toBe(false)
  expect(errors).toHaveBeenCalled()
  errors.mockRestore()
  expect(disk.isEnded).toBe(true)
  expect(system.isStopped).toBe(true)
  expect(tab.state).toBe(TabState.AWAY)
  expect(tab.story).toEqual([expect.stringContaining(NOT_SAVED)])
})

test("a page that is left while its mount is over loses nothing if nothing had changed", async () => {
  const tab = await browser.lead()
  const { system } = browser
  failForGood(system.w)
  Atomics.store(system.w, Head.DISK_GONE, 1)
  void system.is(FileState.CHANGED)
  expect(tab.leave()).toBe(true)
  expect(browser.note).toBe("")
})

test("a page that is left says what was changed after its file was given up", async () => {
  const tab = await browser.lead()
  tab.setHidden(true)
  await browser.system.is(FileState.CLOSED)
  browser.system.writes()
  // The disk Worker's word has not reached the page yet.
  expect(tab.leave()).toBe(false)
  expect(browser.note).toContain(NOT_SAVED)
})

test("a store that has failed is told once. The programs go on, and the tab gives its file up like any other", async () => {
  const tab = await browser.lead()
  const { system, disk } = browser
  failForGood(system.w)
  for (let i = 0; i < 2; i++) disk.says(DiskNews.UNSAVED, { refusal: StoreErrno.IO })
  await settle()
  expect(tab.state).toBe(TabState.LEADING)
  expect(tab.story).toEqual([expect.stringContaining("nothing in this tab is saved any more")])
  expect(system.isStopped).toBe(false)
  expect(browser.note).toContain("were not saved")
  tab.setHidden(true)
  await system.is(FileState.CLOSED)
  expect(tab.state).toBe(TabState.AWAY)
  tab.setHidden(false)
  await system.is(FileState.OPEN)
  expect(tab.state).toBe(TabState.LEADING)
  expect(tab.story).toHaveLength(1)
  expect(browser.note).toContain("were not saved")
})

test.each([true, false])(
  "on a computer a hidden tab gives its file up once its store has failed. It was hidden first: %p",
  async (isHiddenFirst) => {
    const tab = await browser.lead({ keepsWhenHidden: true })
    const { system, disk } = browser
    const fails = async (): Promise<void> => {
      failForGood(system.w)
      disk.says(DiskNews.UNSAVED, { refusal: StoreErrno.IO })
      await settle()
    }
    if (!isHiddenFirst) await fails()
    expect(system.w[Head.DISK_HOLD]).toBe(DiskHold.KEEP)
    tab.setHidden(true)
    if (isHiddenFirst) expect(system.w[Head.DISK_HOLD]).toBe(DiskHold.KEEP)
    if (isHiddenFirst) await fails()
    expect(system.w[Head.DISK_HOLD]).toBe(DiskHold.LET_GO)
    await system.is(FileState.CLOSED)
    expect(tab.state).toBe(TabState.AWAY)
    expect(system.isStopped).toBe(false)
    // Another tab has saved something meanwhile, so this one starts anew and can save again.
    tab.setHidden(false)
    await system.is(FileState.CHANGED)
    expect(browser.systems).toHaveLength(2)
    expect(tab.state).toBe(TabState.LEADING)
  },
)

test("a tab that loses something twice says it twice", async () => {
  const tab = await browser.lead()
  for (let round = 0; round < 2; round++) {
    const { system } = browser
    tab.setHidden(true)
    await system.is(FileState.CLOSED)
    system.writes()
    tab.setHidden(false)
    await system.is(FileState.CHANGED)
  }
  const loss = expect.stringContaining(NOT_SAVED)
  expect(tab.story).toEqual([loss, loss])
  // It can be a save of its own that broke off.
  expect(tab.story[0]).toContain("or the last save got there only in part")
})

test("a tab that is hidden while it starts gives up its disk Worker, and the old start does no harm to the next one", async () => {
  const programs = Promise.withResolvers<void>()
  browser.beforeMount = programs.promise
  const tab = await browser.lead()
  expect(tab.state).toBe(TabState.STARTING)
  const [first] = browser.disks
  tab.setHidden(true)
  expect(first!.isEnded).toBe(true)
  expect(tab.state).toBe(TabState.AWAY)
  tab.setHidden(false)
  // The first start goes on only now, and wants to mount.
  programs.resolve()
  await settle()
  expect(browser.disks).toHaveLength(2)
  expect(browser.disk.count("mount")).toBe(0)
  expect(tab.state).toBe(TabState.FOLLOWING)
  browser.disk.isFirst()
  await settle()
  expect(tab.state).toBe(TabState.LEADING)
  expect(browser.disk.count("mount")).toBe(1)
  expect(tab.story).toEqual([])
})

test("a tab that is hidden just before its start is over does not lead, and ends what has started", async () => {
  const installed = Promise.withResolvers<void>()
  browser.afterMount = installed.promise
  const tab = await browser.lead()
  tab.setHidden(true)
  installed.resolve()
  await settle()
  expect(tab.state).toBe(TabState.AWAY)
  expect(browser.system.isStopped).toBe(true)
  expect(tab.system).toBeUndefined()
})

test("a start waits until the one that was given up before it has ended its system", async () => {
  const installed = Promise.withResolvers<void>()
  browser.afterMount = installed.promise
  browser.systemsEndAtOnce = false
  const tab = await browser.lead()
  tab.setHidden(true)
  tab.setHidden(false)
  browser.disk.isFirst()
  await settle()
  // The first one goes on, because nothing can stop it in the middle.
  expect(browser.disks).toHaveLength(2)
  expect(browser.disk.count("mount")).toBe(0)
  installed.resolve()
  await settle()
  expect(browser.systems).toHaveLength(1)
  expect(browser.system.isStopped).toBe(true)
  expect(browser.disk.count("mount")).toBe(0)
  browser.system.ends()
  await settle()
  expect(browser.systems).toHaveLength(2)
  expect(tab.state).toBe(TabState.LEADING)
  expect(tab.story).toEqual([])
})

test("a start does not wait for one that was given up while it only loaded its programs", async () => {
  browser.beforeMount = new Promise(() => {})
  const tab = await browser.lead()
  tab.setHidden(true)
  tab.setHidden(false)
  browser.beforeMount = Promise.resolve()
  browser.disk.isFirst()
  await settle()
  expect(browser.systems).toHaveLength(1)
  expect(tab.state).toBe(TabState.LEADING)
})

test("on a computer a start goes on in a hidden tab, but not in one that is left", async () => {
  const programs = Promise.withResolvers<void>()
  browser.beforeMount = programs.promise
  const tab = await browser.lead({ keepsWhenHidden: true })
  tab.setHidden(true)
  expect(tab.state).toBe(TabState.STARTING)
  expect(tab.leave()).toBe(true)
  expect(browser.disk.isEnded).toBe(true)
  programs.resolve()
})

test("a tab that is hidden again while it takes its file back gives it up also if it has the lock already", async () => {
  const tab = await browser.lead()
  const { system, disk } = browser
  tab.setHidden(true)
  await system.is(FileState.CLOSED)
  tab.setHidden(false)
  expect(tab.state).toBe(TabState.RETURNING)
  expect(system.w[Head.DISK_HOLD]).toBe(DiskHold.KEEP)
  tab.setHidden(true)
  expect(tab.state).toBe(TabState.AWAY)
  expect(disk.count("withdraw")).toBe(1)
  expect(system.w[Head.DISK_HOLD]).toBe(DiskHold.LET_GO)
})

test("a hidden tab does not start over when it hears that another one has written", async () => {
  const tab = await browser.lead()
  const { system, disk } = browser
  tab.setHidden(true)
  await system.is(FileState.CLOSED)
  tab.setHidden(false)
  tab.setHidden(true)
  await system.is(FileState.CHANGED)
  expect(tab.state).toBe(TabState.AWAY)
  expect(system.isStopped).toBe(true)
  expect(disk.isEnded).toBe(true)
  expect(browser.systems).toHaveLength(1)
  tab.setHidden(false)
  browser.disk.isFirst()
  await settle()
  expect(tab.state).toBe(TabState.LEADING)
})

test("a tab that is hidden while its old system still ends gives the file up, and does not start", async () => {
  browser.systemsEndAtOnce = false
  const tab = await browser.lead()
  const { system, disk } = browser
  tab.setHidden(true)
  await system.is(FileState.CLOSED)
  tab.setHidden(false)
  await system.is(FileState.CHANGED)
  expect(tab.system).toBeUndefined()
  tab.setHidden(true)
  expect(tab.state).toBe(TabState.AWAY)
  expect(disk.isEnded).toBe(true)
  // Back already, and in line. Two systems at once would need twice the memory.
  tab.setHidden(false)
  browser.disk.isFirst()
  await settle()
  expect(browser.systems).toHaveLength(1)
  system.ends()
  await settle()
  expect(browser.systems).toHaveLength(2)
  expect(tab.state).toBe(TabState.LEADING)
})

test("a tab whose Worker stood still in the middle of a change starts over with a new disk Worker", async () => {
  const tab = await browser.lead()
  const { system, disk } = browser
  system.isCutShort = true
  tab.setHidden(true)
  await system.is(FileState.CLOSED)
  tab.setHidden(false)
  await system.is(FileState.CHANGED)
  expect(disk.isEnded).toBe(true)
  expect(browser.disks).toHaveLength(2)
  expect(tab.state).toBe(TabState.FOLLOWING)
})

test("a tab gets in line again and again while the disk is in trouble, but not without a pause", async () => {
  const tab = await browser.open()
  for (let i = 0; i < 4; i++) {
    browser.disk.says(DiskNews.FAILED, { error: "UnknownError" })
    await settle()
  }
  expect(browser.disks).toHaveLength(4)
  expect(browser.disk.isEnded).toBe(true)
  expect(tab.state).toBe(TabState.FOLLOWING)
  // It says once what is wrong, not each time.
  expect(tab.story).toEqual(["the disk Worker failed: UnknownError"])
  while (browser.disks.length < 5) await Bun.sleep(10)
  browser.disk.isFirst()
  await settle()
  expect(tab.state).toBe(TabState.LEADING)
})

test("a tab that nobody sees stays out of the line after a failure, and says what was lost only when somebody looks", async () => {
  const tab = await browser.lead()
  const { system, disk } = browser
  tab.setHidden(true)
  await system.is(FileState.CLOSED)
  system.writes()
  await browser.loses(disk)
  expect(tab.state).toBe(TabState.AWAY)
  expect(browser.disks).toHaveLength(1)
  // A phone may end the page before anybody has read it.
  expect(browser.note).toContain(NOT_SAVED)
  tab.setHidden(false)
  expect(browser.note).toBe("")
  expect(browser.disks).toHaveLength(2)
  expect(tab.story).toEqual([expect.stringContaining(NOT_SAVED)])
})

test("a tab opens although the browser's storage is gone for a moment", async () => {
  browser.failures = 3
  const tab = await browser.lead()
  expect(tab.state).toBe(TabState.LEADING)
})

test("a clear is heard also when it comes before there is a tab", async () => {
  const { root } = browser
  browser.root = async () => {
    browser.record = undefined
    browser.loseRecords()
    return root.call(browser)
  }
  const tab = await browser.open()
  await settle()
  expect(tab.state).toBe(TabState.CLEARED)
  expect(browser.disk.isEnded).toBe(true)
})

test("a disk Worker that ends before it has mounted is replaced", async () => {
  const tab = await browser.open()
  const { disk } = browser
  disk.mountsItself = false
  disk.isFirst()
  await settle()
  expect(disk.count("mount")).toBe(1)
  await browser.loses(disk)
  expect(browser.disks).toHaveLength(2)
  browser.disk.isFirst()
  await settle()
  expect(tab.state).toBe(TabState.LEADING)
})

test("a disk Worker that ends before its first word is replaced, and the tab says so", async () => {
  browser.startLimitMs = 40
  const tab = await browser.open()
  const [silent] = browser.disks
  while (browser.disks.length < 2) await settle()
  expect(silent!.isEnded).toBe(true)
  expect(tab.story).toEqual(["the disk Worker failed: nothing came from it for 0.04 s"])
  browser.disk.isFirst()
  await settle()
  expect(tab.state).toBe(TabState.LEADING)
})

test("a disk Worker that waits in line for longer than its start may take is left alone", async () => {
  browser.startLimitMs = 20
  const tab = await browser.open()
  browser.disk.says(DiskNews.HERE)
  await Bun.sleep(100)
  expect(browser.disks).toHaveLength(1)
  expect(tab.story).toEqual([])
})

test("a disk Worker that starts slowly gets twice as long the next time", async () => {
  const [first, second] = [7, 14]
  browser.startLimitMs = 20 * first
  const waits = spyOn(globalThis, "setInterval")
  const isAsked = (ms: number): boolean => waits.mock.calls.some(([, asked]) => asked === ms)
  await browser.open()
  expect([isAsked(first), isAsked(second)]).toEqual([true, false])
  while (browser.disks.length < 2) await settle()
  expect(isAsked(second)).toBe(true)
  waits.mockRestore()
})

test("time in which the page was stopped does not count for the start of its disk Worker", async () => {
  browser.startLimitMs = 200
  await browser.open()
  await settle()
  // Nothing of the page runs meanwhile, and its timers are all late.
  Bun.sleepSync(400)
  await Bun.sleep(20)
  expect(browser.disks).toHaveLength(1)
})

test("a disk Worker whose script does not load is replaced", async () => {
  const tab = await browser.open()
  browser.disk.onerror!({})
  expect(browser.disks).toHaveLength(2)
  expect(tab.story).toEqual(["the disk Worker failed: its script did not load"])
})

test("a start hears how many have failed before it, and is counted as one when it fails", async () => {
  browser.afterMount = Promise.reject(new Error("nothing came from Worker 0 for 20 s"))
  const tab = await browser.lead()
  expect(tab.story).toEqual([expect.stringContaining("nothing came from Worker 0")])
  browser.afterMount = Promise.resolve()
  browser.disk.isFirst()
  await settle()
  expect(tab.state).toBe(TabState.LEADING)
  expect(browser.limits.map((limit) => limit?.failures)).toEqual([0, 1])
})

test("closing a tab ends its start", async () => {
  const installed = Promise.withResolvers<void>()
  browser.afterMount = installed.promise
  const tab = await browser.lead()
  expect(tab.state).toBe(TabState.STARTING)
  const closing = tab.close()
  expect(tab.state).toBe(TabState.CLOSED)
  installed.resolve()
  expect(await closing).toBe(true)
  // Nothing of it is left once that is answered.
  expect(browser.system.isStopped).toBe(true)
  // Nothing brings it back.
  tab.setHidden(true)
  tab.setHidden(false)
  expect(tab.state).toBe(TabState.CLOSED)
  expect(browser.disks).toHaveLength(1)
})

test("closing a tab says that something is lost also when its disk Worker ends meanwhile", async () => {
  const tab = await browser.lead()
  const { system, disk } = browser
  system.writes()
  const closing = tab.close()
  await browser.loses(disk)
  expect(await closing).toBe(false)
  expect(tab.state).toBe(TabState.CLOSED)
})

test("closing a tab says that something is lost if a program changes it after the last save", async () => {
  browser.systemsEndAtOnce = false
  const tab = await browser.lead()
  const { system } = browser
  const closing = tab.close()
  await system.is(FileState.CLOSED)
  // The file is given up, and the programs are told to end, but this one is still at it.
  expect(system.isStopped).toBe(true)
  system.writes()
  system.ends()
  expect(await closing).toBe(false)
  expect(browser.note).toContain(NOT_SAVED)
})

test("a page that is left while its tab still ends the programs says what they have changed after the last save", async () => {
  browser.systemsEndAtOnce = false
  const tab = await browser.lead()
  const { system } = browser
  void tab.close()
  await system.is(FileState.CLOSED)
  expect(tab.leave()).toBe(true)
  system.writes()
  expect(tab.leave()).toBe(false)
  expect(browser.note).toContain(NOT_SAVED)
})

test("a page that is left while its tab is closing says what went when the disk Worker ended before the last save", async () => {
  browser.systemsEndAtOnce = false
  const tab = await browser.lead()
  const { system, disk } = browser
  system.writes()
  const closing = tab.close()
  await browser.loses(disk)
  expect(tab.leave()).toBe(false)
  expect(browser.note).toContain(NOT_SAVED)
  system.ends()
  expect(await closing).toBe(false)
  expect(tab.leave()).toBe(false)
  expect(browser.note).toContain(NOT_SAVED)
})

test("a page that is left says what went with the programs of a hidden tab, until somebody has looked", async () => {
  const tab = await browser.lead()
  const { system, disk } = browser
  tab.setHidden(true)
  await system.is(FileState.CLOSED)
  system.writes()
  await browser.loses(disk)
  expect(tab.leave()).toBe(false)
  expect(browser.note).toContain(NOT_SAVED)
  tab.setHidden(false)
  expect(tab.story).toEqual([expect.stringContaining(NOT_SAVED)])
  expect(tab.leave()).toBe(true)
  expect(browser.note).toBe("")
})

const STILL_AT_WORK = `a program was still at work when it was ended. ${NOT_SAVED}`

test("closing a tab says that something is lost if a program still finishes a write while it is ended", async () => {
  browser.systemsEndAtOnce = false
  const tab = await browser.lead()
  const { system, disk } = browser
  const closing = tab.close()
  await browser.loses(disk)
  expect(system.isStopped).toBe(true)
  expect(browser.note).toBe("")
  system.writes()
  system.ends()
  expect(await closing).toBe(false)
  expect(tab.leave()).toBe(false)
  expect(browser.note).toContain(NOT_SAVED)
})

test.each([
  ["before", false],
  ["after", true],
])(
  "a hidden tab whose page is left %s its programs have ended says what they still wrote",
  async (_, hasEnded) => {
    browser.systemsEndAtOnce = false
    const tab = await browser.lead()
    const { system, disk } = browser
    tab.setHidden(true)
    await system.is(FileState.CLOSED)
    await browser.loses(disk)
    system.writes()
    if (hasEnded) system.ends()
    await settle()
    expect(tab.leave()).toBe(false)
    expect(browser.note).toContain(NOT_SAVED)
    system.ends()
    await settle()
    // Whoever comes back reads it once.
    tab.setHidden(false)
    expect(tab.story.filter((line) => line.includes(NOT_SAVED))).toEqual([STILL_AT_WORK])
    expect(tab.leave()).toBe(true)
  },
)

test("a tab that somebody looks at says it too, and leaves no note", async () => {
  browser.systemsEndAtOnce = false
  const tab = await browser.lead()
  const { system, disk } = browser
  await browser.loses(disk)
  system.writes()
  system.ends()
  await settle()
  expect(tab.story.at(-1)).toBe(STILL_AT_WORK)
  expect(browser.note).toBe("")
})

test("programs that write nothing more while they are ended have lost nothing", async () => {
  browser.systemsEndAtOnce = false
  const tab = await browser.lead()
  const { system, disk } = browser
  const closing = tab.close()
  await browser.loses(disk)
  system.ends()
  expect(await closing).toBe(true)
  expect(browser.note).toBe("")
})

test("a closed tab lets go of its system's memory", async () => {
  const tab = await browser.lead()
  const { system } = browser
  void system.is(FileState.CLOSED)
  expect(await tab.close()).toBe(true)
  // Nothing writes there now, but it shows whether the tab still looks.
  system.writes()
  expect(tab.leave()).toBe(true)
  expect(browser.note).toBe("")
})

test("what the page before has lost is no loss of this one, but its note stays", async () => {
  const tab = await browser.lead()
  browser.system.writes()
  expect(tab.leave()).toBe(false)
  const next = await browser.open()
  expect(next.leave()).toBe(true)
  expect(browser.note).toContain(NOT_SAVED)
})

test("a closed tab whose page is left does not touch the note of a later tab", async () => {
  const first = await browser.lead()
  void browser.system.is(FileState.CLOSED)
  expect(await first.close()).toBe(true)
  await browser.lead()
  browser.disk.says(DiskNews.UNSAVED, { refusal: StoreErrno.NOSPC })
  await settle()
  expect(browser.note).toContain(FULL)
  expect(first.leave()).toBe(true)
  expect(browser.note).toContain(FULL)
})

test("a tab whose site is cleared while it closes says that something is lost", async () => {
  const tab = await browser.lead()
  browser.system.writes()
  const closing = tab.close()
  browser.record = undefined
  browser.loseRecords()
  expect(await closing).toBe(false)
  expect(tab.state).toBe(TabState.CLOSED)
})

test("a tab whose site was cleared says when it closes that a program still wrote, but leaves no note", async () => {
  browser.systemsEndAtOnce = false
  const tab = await browser.lead()
  const { system } = browser
  browser.record = undefined
  browser.loseRecords()
  await tab.until(TabState.CLEARED)
  system.writes()
  system.ends()
  expect(await tab.close()).toBe(false)
  expect(browser.note).toBe("")
  expect(tab.story).toHaveLength(1)
})

test("closing a tab takes its note back if the disk has taken the last save after all", async () => {
  const tab = await browser.lead()
  browser.disk.says(DiskNews.UNSAVED, { refusal: StoreErrno.NOSPC })
  await settle()
  expect(browser.note).toContain(FULL)
  const closing = tab.close()
  await browser.system.is(FileState.CLOSED)
  expect(await closing).toBe(true)
  expect(browser.note).toBe("")
})

test("whoever closes a tab again hears the same as the first time", async () => {
  const tab = await browser.lead()
  const { system, disk } = browser
  system.writes()
  const closing = tab.close()
  await browser.loses(disk)
  expect(await closing).toBe(false)
  expect(await tab.close()).toBe(false)
})

test("a tab that is being closed does not come back when somebody looks at it", async () => {
  const tab = await browser.lead()
  const { system } = browser
  const closing = tab.close()
  tab.setHidden(false)
  await system.is(FileState.CLOSED)
  expect(await Promise.race([closing, Bun.sleep(100).then(() => "it waits")])).toBe(true)
  expect(tab.state).toBe(TabState.CLOSED)
})

test("a tab that is still closing does not take the note of the next tab away", async () => {
  browser.systemsEndAtOnce = false
  const first = await browser.lead()
  const { system } = browser
  const closing = first.close()
  await system.is(FileState.CLOSED)
  const next = await browser.lead()
  browser.disk.says(DiskNews.UNSAVED, { refusal: StoreErrno.NOSPC })
  await settle()
  system.ends()
  expect(await closing).toBe(true)
  expect(browser.note).toContain(FULL)
  // It is still the next tab's own.
  browser.disk.says(DiskNews.SAVES)
  await settle()
  expect(next.state).toBe(TabState.LEADING)
  expect(browser.note).toBe("")
})

test("a closed tab asks for no records any more, and has none open", async () => {
  const tab = await browser.open()
  browser.failures = 2
  browser.loseRecords()
  await settle()
  expect(await tab.close()).toBe(true)
  const { opens } = browser
  await Bun.sleep(100)
  expect(browser.opens).toBe(opens)
  expect(browser.connections).toBe(0)
})

test("a tab that asks for its record again keeps only one connection", async () => {
  const tab = await browser.open()
  browser.findFailures = 1
  browser.loseRecords()
  while (browser.opens < 3) await settle()
  await settle()
  expect(browser.connections).toBe(1)
  await tab.close()
  expect(browser.connections).toBe(0)
})

test("records that come only after the tab was closed are closed too", async () => {
  const tab = await browser.open()
  const late = Promise.withResolvers<void>()
  const { openRecords } = browser
  browser.openRecords = async (onLost) => {
    await late.promise
    return openRecords.call(browser, onLost)
  }
  browser.loseRecords()
  await tab.close()
  expect(browser.connections).toBe(0)
  late.resolve()
  await settle()
  expect(browser.opens).toBe(2)
  expect(browser.connections).toBe(0)
})

test("after a sign of a clear the disk Worker waits until the tab has found its record again", async () => {
  await browser.lead()
  const { w } = browser.system
  expect(siteState(w)).toBe(SiteState.KEPT)
  browser.failures = 1
  browser.loseRecords()
  await settle()
  browser.findFailures = 1
  const seen = new Set<SiteState>()
  for (const { opens } = browser; browser.opens < opens + 2; await settle()) seen.add(siteState(w))
  expect(Array.from(seen)).toEqual([SiteState.UNSURE])
  while (siteState(w) === SiteState.UNSURE) await settle()
  expect(siteState(w)).toBe(SiteState.KEPT)
})

test("a system that starts while the tab looks into a sign of a clear waits too", async () => {
  const booted = Promise.withResolvers<void>()
  browser.afterMount = booted.promise
  await browser.lead()
  const found = Promise.withResolvers<void>()
  const { openRecords } = browser
  browser.openRecords = async (onLost) => {
    await found.promise
    return openRecords.call(browser, onLost)
  }
  browser.loseRecords()
  booted.resolve()
  await settle()
  const { w } = browser.system
  expect(siteState(w)).toBe(SiteState.UNSURE)
  found.resolve()
  while (siteState(w) === SiteState.UNSURE) await settle()
  expect(siteState(w)).toBe(SiteState.KEPT)
})

/** The browser finds the records only when the test says so, each time that a tab opens them. */
function findsLater(): PromiseWithResolvers<void>[] {
  const looks: PromiseWithResolvers<void>[] = []
  const { openRecords } = browser
  browser.openRecords = async (onLost) => {
    const records = await openRecords.call(browser, onLost)
    const look = Promise.withResolvers<void>()
    looks.push(look)
    return { ...records, find: (volume) => look.promise.then(() => records.find(volume)) }
  }
  return looks
}

test("a tab that hears of a second sign while it looks into the first one is sure only after both looks", async () => {
  await browser.lead()
  const { w } = browser.system
  const looks = findsLater()
  browser.loseRecords()
  await settle()
  browser.loseRecords()
  await settle()
  expect(looks).toHaveLength(2)
  looks[0]!.resolve()
  await settle()
  expect(siteState(w)).toBe(SiteState.UNSURE)
  looks[1]!.resolve()
  await settle()
  expect(siteState(w)).toBe(SiteState.KEPT)
})

/** A tab looks for its file this often. */
const FILE_CHECK_MS = 5000
test("a tab does not look for its file while it looks into a sign of a clear", async () => {
  const clocks = spyOn(globalThis, "setInterval")
  await browser.lead()
  const [checkFile] = clocks.mock.calls.find(([, ms]) => ms === FILE_CHECK_MS)!
  clocks.mockRestore()
  const looks = findsLater()
  const root = spyOn(browser, "root")
  browser.loseRecords()
  await settle()
  checkFile()
  expect(root).not.toHaveBeenCalled()
  looks[0]!.resolve()
  await settle()
  checkFile()
  expect(root).toHaveBeenCalledTimes(1)
})
