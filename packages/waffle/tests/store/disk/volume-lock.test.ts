/** The locks by which one disk Worker has a volume, and pages hear when it has it no more. */
import { expect, test } from "bun:test"
import { FakeLocks } from "../../../../../tools/waffle-sim/origin/locks.ts"
import {
  type OriginTaskKind,
  type OriginTasks,
  realmTasks,
} from "../../../../../tools/waffle-sim/origin/tasks.ts"
import {
  freeVolume,
  hasVolumeOwner,
  holdVolume,
  isVolumeTaken,
  lifeLock,
  VolumeLine,
} from "../../../store/disk/disk-watch.ts"
import { holdLock } from "../../../store/disk/web-locks.ts"
import { HeldTasks } from "../../fixtures/held-tasks.ts"

const VOLUME = "one"
const LOCK = `volume:${VOLUME}`
/** The one that pages look at. */
const OWNER = `owner:${VOLUME}`
const LIFE = "mine"
const isTurn = (name: string): boolean => name.startsWith("turn:")
/** Longer than any answer takes here. */
const settled = (): Promise<void> => Bun.sleep(5)

/** The browser goes on while the page "busy" has no time, and that one hears everything afterwards. */
class BusyPage implements OriginTasks {
  isBusy = false
  private later: (() => void)[] = []
  post(client: string, task: () => void, why: OriginTaskKind): void {
    if (this.isBusy && client === "busy") this.later.push(task)
    else realmTasks.post(client, task, why)
  }
  goOn(): void {
    this.isBusy = false
    for (const task of this.later.splice(0)) task()
  }
}

test("while a disk Worker has a volume it has two more locks, one each time with another name, and gives that one back last", async () => {
  const locks = new FakeLocks()
  const disk = locks.manager("disk")
  const names = new Set<string>()
  for (let i = 0; i < 3; i++) {
    const giveBack = await holdVolume(VOLUME, undefined, disk)
    const [turn, ...more] = locks.heldNames().filter(isTurn)
    expect([more, locks.held(LOCK), locks.held(OWNER)]).toEqual([[], true, true])
    names.add(turn!)
    const over: string[] = []
    for (const name of [turn!, OWNER, LOCK]) void locks.whenFree(name).then(() => over.push(name))
    await giveBack()
    // A page that hears that the turn is over looks at the other one at once.
    expect(over).toEqual([LOCK, OWNER, turn!])
    expect(locks.heldNames()).toEqual([])
  }
  expect(names.size).toBe(3)
})
test("the other locks are asked for first, so whoever sees the volume taken sees them too", async () => {
  const locks = new FakeLocks()
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  expect(locks.requested.at(-1)).toBe(LOCK)
  expect(locks.requested.length).toBe(3)
})
test("who gives up waiting for a volume leaves nothing behind", async () => {
  const locks = new FakeLocks()
  const giveBack = await holdVolume(VOLUME, undefined, locks.manager("first"))
  const over = new AbortController()
  const waiting = holdVolume(VOLUME, over.signal, locks.manager("second"))
  await locks.whenQueued(LOCK)
  over.abort(new Error("no longer wanted"))
  await expect(waiting).rejects.toThrow("no longer wanted")
  expect(locks.entries("second")).toBe(0)
  await giveBack()
  expect(locks.heldNames()).toEqual([])
})
test("a browser that refuses the other locks keeps nobody from the volume, or from giving it back", async () => {
  const locks = new FakeLocks()
  locks.refuse = (name) => isTurn(name) || name === OWNER
  const giveBack = await holdVolume(VOLUME, undefined, locks.manager("disk"))
  expect(locks.heldNames()).toEqual([LOCK])
  await giveBack()
  expect(locks.heldNames()).toEqual([])
})
test("a page that looks whether a volume is taken never has its lock, and doesn't ask who has which lock", async () => {
  const locks = new FakeLocks()
  const page = locks.manager("page")
  expect(await hasVolumeOwner(VOLUME, page)).toBe(false)
  const giveBack = await holdVolume(VOLUME, undefined, locks.manager("disk"))
  expect(await hasVolumeOwner(VOLUME, page)).toBe(true)
  await giveBack()
  expect(await hasVolumeOwner(VOLUME, page)).toBe(false)
  // At that question Chromium ends the pages that it keeps for going back.
  expect([locks.requested.filter((name) => name === LOCK), locks.queries]).toEqual([[LOCK], 0])
})
test("a disk Worker that looks whether a volume is taken doesn't ask who has which lock either", async () => {
  const locks = new FakeLocks()
  const [disk, other] = [locks.manager("disk"), locks.manager("other")]
  const giveBack = await holdVolume(VOLUME, undefined, disk)
  expect(await isVolumeTaken(VOLUME, other)).toBe(true)
  await giveBack()
  // Also when a page has the lock that pages look at.
  await holdLock(locks.manager("page"), OWNER)
  expect([await isVolumeTaken(VOLUME, other), locks.queries]).toEqual([false, 0])
})
test("a page that is busy when it hears that a volume is free keeps nobody from it, and other pages hear who has it", async () => {
  const busy = new BusyPage()
  busy.isBusy = true
  const locks = new FakeLocks(busy)
  const page = locks.manager("page")
  const isLate = hasVolumeOwner(VOLUME, locks.manager("busy"))
  // It has the lock that pages look at, and hasn't heard of that.
  expect([locks.holder(OWNER), await hasVolumeOwner(VOLUME, page)]).toEqual(["busy", false])
  const giveBack = await holdVolume(VOLUME, undefined, locks.manager("disk"))
  expect([locks.holder(LOCK), await hasVolumeOwner(VOLUME, page)]).toEqual(["disk", true])
  await giveBack()
  expect([locks.entries("disk"), await hasVolumeOwner(VOLUME, page)]).toEqual([0, false])
  busy.goOn()
  expect(await isLate).toBe(false)
  await settled()
  expect(locks.heldNames()).toEqual([])
})

test("a wait that is given up just as the lock comes is over only when others can have the lock", async () => {
  const tasks = new HeldTasks()
  const locks = new FakeLocks(tasks)
  const first = Promise.withResolvers<void>()
  void locks.as("first", () => locks.request(LOCK, {}, () => first.promise))
  tasks.run("first")
  const over = new AbortController()
  let isOver = false
  const waiting = holdLock(locks.manager("second"), LOCK, over.signal).finally(
    () => (isOver = true),
  )
  waiting.catch(() => {})
  first.resolve()
  await settled()
  // The browser has given it the lock, and it hasn't heard of that.
  expect([locks.holder(LOCK), tasks.clients]).toEqual(["second", ["second"]])
  over.abort()
  await settled()
  // If it went to sleep now, nobody else could ever have the lock.
  expect([isOver, locks.held(LOCK)]).toEqual([false, true])
  while (tasks.clients.length > 0) {
    tasks.run("second")
    await settled()
  }
  expect([isOver, locks.held(LOCK)]).toEqual([true, false])
  await expect(waiting).rejects.toThrow()
})

/** A site with a disk Worker that lives. */
async function siteWithDisk(tasks?: OriginTasks): Promise<FakeLocks> {
  const locks = new FakeLocks(tasks)
  await holdLock(locks.manager("disk"), lifeLock(LIFE))
  return locks
}
test("who waits for the end of a leader hears nothing while that one has the volume, and waits on when it is back", async () => {
  const busy = new BusyPage()
  const locks = await siteWithDisk(busy)
  expect(locks.heldNames()).toEqual([lifeLock(LIFE)])
  const disk = locks.manager("disk")
  const signal = new AbortController().signal
  const first = await holdVolume(VOLUME, undefined, disk)
  let isLeft = false
  const line = new VolumeLine(VOLUME, locks.manager("busy"))
  const waiting = line.whenLeft(LIFE, signal).then(() => (isLeft = true))
  await settled()
  busy.isBusy = true
  await first()
  // The page hears of the first end only after the Worker has the volume once more.
  const second = await holdVolume(VOLUME, undefined, disk)
  busy.goOn()
  await settled()
  expect([isLeft, locks.entries("busy")]).toEqual([false, 1])
  await second()
  await waiting
  expect(locks.entries("busy")).toBe(0)
})
test.each([
  { who: "nobody", holder: undefined },
  { who: "another disk Worker", holder: "other" },
])(
  "the wait for the end of a leader is over at once when $who has the volume",
  async ({ holder }) => {
    const locks = await siteWithDisk()
    if (holder) await holdVolume(VOLUME, undefined, locks.manager(holder))
    const line = new VolumeLine(VOLUME, locks.manager("page"))
    await line.whenLeft(LIFE, new AbortController().signal)
    expect(locks.entries("page")).toBe(0)
  },
)
test("who waits for the end of a leader hears of it also when the browser doesn't end that disk Worker", async () => {
  const locks = await siteWithDisk()
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const page = locks.manager("page")
  const line = new VolumeLine(VOLUME, page)
  const isFree = line.whenLeft(LIFE, new AbortController().signal).then(() => !locks.held(LOCK))
  await settled()
  expect(locks.entries("page")).toBe(1)
  await freeVolume(VOLUME, LIFE, locks.manager("leader"))
  expect(await isFree).toBe(true)
  expect(locks.heldNames()).toEqual([lifeLock(LIFE)])
})
test("a page that waits again behind the same disk Worker doesn't ask who has which lock, and neither does one that finds nobody after it", async () => {
  const locks = await siteWithDisk()
  const giveBack = await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const line = new VolumeLine(VOLUME, locks.manager("page"))
  for (let i = 0; i < 3; i++) {
    const over = new AbortController()
    const waiting = line.whenLeft(LIFE, over.signal)
    await settled()
    expect(locks.entries("page")).toBe(1)
    over.abort(new Error("nobody looks at the page"))
    await expect(waiting).rejects.toThrow("nobody looks at the page")
  }
  const waiting = line.whenLeft(LIFE, new AbortController().signal)
  await settled()
  await giveBack()
  await waiting
  expect([locks.queries, locks.entries("page")]).toEqual([1, 0])
})
test("the wait for a leader isn't a wait for the one before it", async () => {
  const locks = await siteWithDisk()
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const line = new VolumeLine(VOLUME, locks.manager("page"))
  const over = new AbortController()
  const waiting = line.whenLeft(LIFE, over.signal)
  await settled()
  over.abort(new Error("another one leads"))
  await expect(waiting).rejects.toThrow("another one leads")
  // What the page heard of the next leader is old by now: the first one has the volume again.
  await line.whenLeft("next", new AbortController().signal)
  expect([locks.holder(LOCK), locks.entries("page")]).toEqual(["disk", 0])
})
test("behind a disk Worker that got no turn a page looks again and again, until nobody waits any more", async () => {
  const locks = await siteWithDisk()
  locks.refuse = isTurn
  const giveBack = await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const line = new VolumeLine(VOLUME, locks.manager("page"))
  const over = new AbortController()
  const givenUp = line.whenLeft(LIFE, over.signal)
  over.abort(new Error("nobody looks at the page"))
  await expect(givenUp).rejects.toThrow("nobody looks at the page")
  const waiting = line.whenLeft(LIFE, new AbortController().signal)
  await settled()
  await giveBack()
  await waiting
  expect(locks.heldNames()).toEqual([lifeLock(LIFE)])
})
test("a page that loses its time while it takes the volume from its disk Worker keeps nobody waiting for the turn alone", async () => {
  const locks = await siteWithDisk()
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const page = locks.manager("page")
  const taken: string[] = []
  const goOn = Promise.withResolvers<void>()
  const request = async (name: string, options: LockOptions, use: () => unknown) => {
    taken.push(name)
    await page.request(name, options, use)
    // It hears of no answer.
    await goOn.promise
  }
  const freeing = freeVolume(VOLUME, LIFE, { ...page, request: request as LockManager["request"] })
  await settled()
  expect(taken).toEqual([LOCK, OWNER, expect.stringMatching(/^turn:/)])
  expect(locks.heldNames()).toEqual([lifeLock(LIFE)])
  goOn.resolve()
  await freeing
})
