/** A page can be busy for seconds, and hears then what the browser has decided long ago. Nobody else may have to wait for it. */
import { afterEach, expect, test } from "bun:test"
import { IMPATIENT, LOCK, PlayedSite, type PlayedTab, quiet, until } from "./played-site.ts"

const sites: PlayedSite[] = []
function site(): PlayedSite {
  const one = new PlayedSite()
  sites.push(one)
  return one
}
afterEach(async () => {
  for (const one of sites.splice(0)) await one.end()
})
/** The first one leads, and all others are in line behind it. */
async function tabsOf(all: PlayedSite, ...names: readonly string[]): Promise<PlayedTab[]> {
  const tabs: PlayedTab[] = []
  for (const name of names) {
    const tab = all.open(name, { parks: true })
    tabs.push(tab)
    if (tabs.length === 1) {
      await tab.leads()
      continue
    }
    await tab.follows(tabs[0]!)
    await tab.standsInLine()
  }
  return tabs
}
const ORDERS = ["locks", "words"] as const

test.each(ORDERS)(
  "a tab that is seen again has its volume at once while the page in line is busy, and that one follows it all the time (%s first)",
  async (first) => {
    const all = site()
    const [a, b] = await tabsOf(all, "a", "b")
    b!.isBusy()
    a!.hide()
    await quiet()
    a!.show()
    await a!.leads()
    await b!.isFree(first)
    await b!.standsInLine()
    // Its terminals would be connected anew if it had joined once more.
    expect([a!.starts, a!.runtimes.length, b!.starts, b!.story]).toEqual([1, 1, 0, ["follower"]])
    a!.close()
    await b!.leads()
  },
)
test("a page that joins and is busy after its first question keeps nobody from the volume", async () => {
  const all = site()
  const [a] = await tabsOf(all, "a")
  a!.hide()
  const b = all.open("b")
  b.isBusy()
  await quiet()
  a!.show()
  await a!.leads()
  await b.isFree("locks")
  await b.follows(a!)
  expect([a!.starts, a!.runtimes.length, b.role]).toEqual([1, 1, "follower"])
})
test("of two tabs in line one leads at once although the page of the other is busy", async () => {
  const all = site()
  const [a, b, c] = await tabsOf(all, "a", "b", "c")
  b!.isBusy()
  a!.close()
  await c!.leads()
  await b!.isFree("locks")
  await b!.follows(c!)
  expect([b!.starts, c!.starts]).toEqual([0, 1])
})
test("a busy page that hears of the next leader before its turn is over goes on with that one", async () => {
  const all = site()
  const [a, b, c] = await tabsOf(all, "a", "b", "c")
  b!.isBusy()
  a!.hide()
  await c!.leads()
  await b!.isFree("words")
  await b!.follows(c!)
  await b!.standsInLine()
  // It never joins anew.
  expect([b!.starts, b!.story.filter((word) => !word.startsWith("follower"))]).toEqual([0, []])
})

test("a tab that goes on with the next leader has left the line behind the last one", async () => {
  const all = site()
  const [a, b] = await tabsOf(all, "a", "b")
  a!.isBusy()
  // The browser takes the volume from the disk Worker, and not yet the other lock.
  await all.locks.request(LOCK, { steal: true }, () => undefined)
  const c = all.open("c", IMPATIENT)
  await b!.follows(c)
  await b!.standsInLine()
  await a!.isFree("locks")
})

/** How two tabs hear that nobody has the volume: at once, or one after the other. */
const MEETINGS: Record<string, (a: PlayedTab, b: PlayedTab) => () => Promise<void>> = {
  "at the same moment": (a, b) => {
    const { promise, resolve } = Promise.withResolvers<void>()
    a.slowLocks = b.slowLocks = promise
    return async () => resolve()
  },
  "the later one first": (a, b) => {
    const [one, other] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
    a.slowLocks = one.promise
    b.slowLocks = other.promise
    return async () => {
      other.resolve()
      await Promise.resolve()
      one.resolve()
    }
  },
}
test.each(
  Object.entries(MEETINGS).flatMap(([order, meet]) =>
    [false, true].map((isSlow) => ({ order, meet, isSlow })),
  ),
)(
  "of two tabs that both hear $order that nobody has the volume one leads and the other follows (one app takes long to start: $isSlow)",
  async ({ meet, isSlow }) => {
    const all = site()
    const [a, b] = [all.open("a", { isHidden: true }), all.open("b", { isHidden: true })]
    await quiet()
    const answer = meet(a, b)
    const late = Promise.withResolvers<void>()
    if (isSlow) b.before = () => late.promise
    a.show()
    b.show()
    await answer()
    await until(() => a.starts + b.starts === 2, "both start")
    await until(() => [a, b].some(({ role }) => role === "leader"), "a leader")
    late.resolve()
    const [leader, other] = a.role === "leader" ? [a, b] : [b, a]
    await other.follows(leader)
    await quiet()
    expect([a, b].map(({ starts, presence }) => [starts, presence.state.error])).toEqual([
      [1, undefined],
      [1, undefined],
    ])
    expect([leader.role, other.role, other.story.includes("leader")]).toEqual([
      "leader",
      "follower",
      false,
    ])
    await until(() => other.runtimes.every(({ isGone }) => isGone), "its runtime is gone")
    expect(all.locks.queued(LOCK)).toEqual([])
  },
)

/** Longer than a page waits before it looks again. */
const LOOKS_MS = 180
test("a tab in line asks the browser once, a hidden one never, and one that is seen again not either", async () => {
  const all = site()
  const [, b] = await tabsOf(all, "a", "b")
  const before = all.locks.queries
  await Bun.sleep(LOOKS_MS)
  expect(all.locks.queries).toBe(before)
  b!.hide()
  await Bun.sleep(LOOKS_MS)
  expect(all.locks.queries).toBe(before)
  // It still knows what it waits for.
  b!.show()
  await Bun.sleep(LOOKS_MS)
  expect(all.locks.queries).toBe(before)
  await b!.standsInLine()
})
test("a tab that joins and leads doesn't ask who has which lock, because Chromium then ends pages that it keeps for going back", async () => {
  const all = site()
  const a = all.open("a", { parks: true })
  await a.leads()
  a.hide()
  await quiet()
  a.show()
  await a.leads()
  expect(all.locks.queries).toBe(0)
})
test.each([
  { does: "leads", role: "leader", next: () => {} },
  { does: "has parked", role: "parked", next: (tab: PlayedTab) => tab.hide() },
])(
  "a tab that $does doesn't ask who has which lock when the last leader, whose page was busy, still says that it leads",
  async ({ role, next }) => {
    const all = site()
    const [a, b] = await tabsOf(all, "a", "b")
    a!.isBusy()
    a!.endDisk()
    await b!.leads()
    next(b!)
    await quiet()
    const [said, queries] = [a!.answers, all.locks.queries]
    await a!.isFree("words")
    expect(a!.answers).toBeGreaterThan(said)
    expect([all.locks.queries - queries, b!.role, b!.starts]).toEqual([0, role, 1])
  },
)
test("where the leader has nothing that a page could wait for, a tab looks now and then, but not while it is hidden", async () => {
  const all = site()
  all.locks.refuse = (name) => name.startsWith("turn:")
  const [a, b] = [all.open("a"), all.open("b")]
  await until(() => [a, b].some(({ role }) => role === "leader"), "a leader")
  const [leader, other] = a.role === "leader" ? [a, b] : [b, a]
  await other.follows(leader)
  const looks = async (): Promise<number> => {
    const before = all.locks.queries
    await Bun.sleep(LOOKS_MS)
    return all.locks.queries - before
  }
  const seen = await looks()
  // One each 50 ms at most.
  expect([seen > 0, seen <= 4]).toEqual([true, true])
  other.hide()
  expect(await looks()).toBe(0)
  other.show()
  leader.close()
  await other.leads()
})
