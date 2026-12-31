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
  holdFile,
  holdVolume,
  isVolumeLeft,
  isVolumeTaken,
  lifeLock,
  VolumeLine,
} from "../../../store/disk/disk-watch.ts"
import { type FolderLook, SiteCleared } from "../../../store/disk/disk-file.ts"
import { newPageLife } from "../../../store/page-life.ts"
import { holdStopped } from "../../../store/disk/stopped-lock.ts"
import { type GiveBack, holdLock, whenReleased } from "../../../store/disk/web-locks.ts"
import { HeldTasks } from "../../fixtures/held-tasks.ts"
import { keepForGoingBack } from "./kept-pages.ts"

const VOLUME = "one"
const LOCK = `volume:${VOLUME}`
/** The one that pages look at. */
const OWNER = `owner:${VOLUME}`
const LIFE = "mine"
const isTurn = (name: string): boolean => name.startsWith("turn:")
/** Longer than any answer takes here. */
const settled = (): Promise<void> => Bun.sleep(5)
/** Longer than a disk Worker waits before it looks who has its volume. */
const LOOKED_MS = 700
/** A page behind a disk Worker waits for that one's turn and for its life. */
const WAITS = 2
/** Whoever waits asks again after so long here, far less than in a browser. */
const ASK_AGAIN_MS = 20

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
  // It asks for one more once it has the volume.
  expect(locks.requested.indexOf(LOCK)).toBe(2)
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
  expect([isLeft, locks.entries("busy")]).toEqual([false, WAITS])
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
  expect(locks.entries("page")).toBe(WAITS)
  await freeVolume(VOLUME, LIFE, locks.manager("leader"))
  expect([await isFree, locks.entries("page")]).toEqual([true, 0])
  // The one that pages look at stays with that Worker. Who gets it knows that the Worker is gone.
  expect(locks.heldNames().toSorted()).toEqual([lifeLock(LIFE), OWNER])
})

/** The page of a disk Worker that it has ended, as `freeVolume` finds it. `meanwhile`: what happens right after the browser has answered its first look. */
function pageThatLooks(
  locks: FakeLocks,
  meanwhile: () => Promise<void>,
): Pick<LockManager, "query" | "request"> {
  const page = locks.manager("page")
  let hasLooked = false
  const query = async (): Promise<LockManagerSnapshot> => {
    const answer = await page.query()
    if (!hasLooked) await meanwhile()
    hasLooked = true
    return answer
  }
  return { request: page.request, query }
}
test("a page that takes the volume from its ended disk Worker takes it from nobody who gets it just then", async () => {
  const locks = await siteWithDisk()
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  let hasVolume = false
  const next = holdVolume(VOLUME, undefined, locks.manager("next"))
  void next.then(() => (hasVolume = true))
  await locks.whenQueued(LOCK)
  const page = pageThatLooks(locks, async () => {
    locks.exit("disk")
    await settled()
    // It believes that only while no page may take the volume away.
    expect([locks.holder(LOCK), hasVolume]).toEqual(["next", false])
  })
  await freeVolume(VOLUME, LIFE, page)
  const giveBack = await next
  expect([hasVolume, locks.holder(LOCK), locks.entries("page")]).toEqual([true, "next", 0])
  expect(locks.heldNames().filter(isTurn)).toHaveLength(1)
  await giveBack()
  expect(locks.heldNames()).toEqual([])
})
test("a page without time keeps nobody from the volume for long, and later it takes nothing away from others", async () => {
  const locks = await siteWithDisk()
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const next = holdVolume(VOLUME, undefined, locks.manager("next"))
  await locks.whenQueued(LOCK)
  let isOpen = false
  const page = pageThatLooks(locks, async () => {
    locks.exit("disk")
    // It hears the answer only after the next one has begun to work.
    await next
    isOpen = true
  })
  await freeVolume(VOLUME, LIFE, page)
  expect([isOpen, locks.holder(LOCK), locks.entries("page")]).toEqual([true, "next", 0])
})
/** The browser stops the page "busy" just as that one takes the volume from its disk Worker. */
async function siteWithStoppedPage(): Promise<{ locks: FakeLocks; page: BusyPage }> {
  const busy = new BusyPage()
  const locks = await siteWithDisk(busy)
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  return { locks, page: busy }
}
async function stopWhileItTakes(locks: FakeLocks, busy: BusyPage): Promise<void> {
  const page = locks.manager("busy")
  // A page waits for the end of its disk Worker anyway, and gets that lock too.
  void whenReleased(page, lifeLock(LIFE)).catch(() => {})
  const request = (name: string, options: LockOptions, use: () => unknown) => {
    if (options.steal) busy.isBusy = true
    return page.request(name, options, use)
  }
  // What it hears when it goes on is no matter: others may have taken the locks from it.
  freeVolume(VOLUME, LIFE, { ...page, request: request as LockManager["request"] }).catch(() => {})
  await settled()
  expect([locks.holder(LOCK), locks.holder(OWNER)]).toEqual(["busy", "disk"])
}
test("a page that is stopped just as it takes the volume keeps the next disk Worker waiting only for a moment", async () => {
  const { locks, page } = await siteWithStoppedPage()
  const next = holdVolume(VOLUME, undefined, locks.manager("next"))
  await locks.whenQueued(LOCK)
  await stopWhileItTakes(locks, page)
  locks.exit("disk")
  const giveBack = await next
  expect([locks.holder(LOCK), locks.holder(OWNER)]).toEqual(["next", "next"])
  // Later that page takes nothing from anybody.
  page.goOn()
  await settled()
  expect([locks.holder(LOCK), locks.entries("busy")]).toEqual(["next", 0])
  await giveBack()
  expect(locks.heldNames()).toEqual([])
})
test("a disk Worker that is given up while it looks who has the volume asks for nothing any more", async () => {
  const { locks, page } = await siteWithStoppedPage()
  const over = new AbortController()
  const disk = locks.manager("next")
  const looked = Promise.withResolvers<void>()
  const query = async (): Promise<LockManagerSnapshot> => {
    const answer = await disk.query()
    over.abort(new Error("no longer wanted"))
    looked.resolve()
    return answer
  }
  const next = holdVolume(VOLUME, over.signal, { request: disk.request, query })
  next.catch(() => {})
  await locks.whenQueued(LOCK)
  await stopWhileItTakes(locks, page)
  locks.exit("disk")
  await looked.promise
  await expect(next).rejects.toThrow("no longer wanted")
  await settled()
  expect([locks.holder(LOCK), locks.entries("next")]).toEqual(["busy", 0])
})
test("who waits for the end of a leader hears of it also when that one's page is stopped as it takes the volume", async () => {
  const { locks, page } = await siteWithStoppedPage()
  const line = new VolumeLine(VOLUME, locks.manager("page"))
  const waiting = line.whenLeft(LIFE, new AbortController().signal)
  await settled()
  await stopWhileItTakes(locks, page)
  expect(locks.entries("page")).toBe(WAITS)
  locks.exit("disk")
  await waiting
  expect([locks.holder(LOCK), locks.entries("page")]).toEqual(["busy", 0])
})
test("a disk Worker in line takes the volume from no other disk Worker, although it has the lock that pages look at", async () => {
  const locks = await siteWithDisk()
  await holdLock(locks.manager("disk"), LOCK)
  const over = new AbortController()
  const next = holdVolume(VOLUME, over.signal, locks.manager("next"))
  next.catch(() => {})
  await Bun.sleep(LOOKED_MS)
  expect([locks.queries, locks.holder(LOCK), locks.holder(OWNER)]).toEqual([1, "disk", "next"])
  over.abort(new Error("no longer wanted"))
  await expect(next).rejects.toThrow("no longer wanted")
  expect(locks.entries("next")).toBe(0)
})
test("a disk Worker that gets its volume, or gives up, asks nobody who has which lock", async () => {
  const locks = await siteWithDisk()
  const giveBack = await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const next = holdVolume(VOLUME, undefined, locks.manager("next"))
  await locks.whenQueued(LOCK)
  await giveBack()
  await next
  const over = new AbortController()
  await holdLock(locks.manager("other"), `volume:two`)
  const givenUp = holdVolume("two", over.signal, locks.manager("third"))
  await settled()
  over.abort(new Error("no longer wanted"))
  await expect(givenUp).rejects.toThrow("no longer wanted")
  await Bun.sleep(LOOKED_MS)
  expect([locks.queries, locks.holder("volume:two")]).toEqual([0, "other"])
})
test("a disk Worker without the other locks notices too that its volume was taken", async () => {
  const locks = await siteWithDisk()
  locks.refuse = (name) => isTurn(name) || name === OWNER
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const next = holdVolume(VOLUME, undefined, locks.manager("next"))
  await locks.whenQueued(LOCK)
  const page = pageThatLooks(locks, async () => {
    locks.exit("disk")
    await settled()
  })
  await freeVolume(VOLUME, LIFE, page)
  await next
  expect(locks.holder(LOCK)).toBe("next")
})
/** The browser's word that somebody has taken a lock away comes just before its next answer. */
function hearsLate(manager: Pick<LockManager, "query" | "request">) {
  let hears = Promise.withResolvers<void>()
  const request = async (name: string, options: LockOptions, use: () => unknown) => {
    try {
      const answer = await manager.request(name, options, use)
      if (name.startsWith("asked-")) {
        hears.resolve()
        hears = Promise.withResolvers()
        await settled()
      }
      return answer
    } catch (error) {
      if (!options.signal?.aborted) await hears.promise
      throw error
    }
  }
  return { query: manager.query, request: request as LockManager["request"] }
}
test("a disk Worker that waits for such a page no longer still hears what that one has taken", async () => {
  const locks = await siteWithDisk()
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const next = holdVolume(VOLUME, undefined, hearsLate(locks.manager("next")))
  await locks.whenQueued(LOCK)
  const goOn = Promise.withResolvers<void>()
  const page = pageThatLooks(locks, async () => {
    locks.exit("disk")
    await settled()
  })
  const request = async (name: string, options: LockOptions, use: () => unknown) => {
    await page.request(name, options, use)
    // It hears of no answer about what it takes.
    if (options.steal) await goOn.promise
  }
  const freeing = freeVolume(VOLUME, LIFE, {
    ...page,
    request: request as LockManager["request"],
  })
  await next
  expect([locks.holder(LOCK), locks.queued(LOCK)]).toEqual(["next", []])
  goOn.resolve()
  await freeing
})
test("a disk Worker that is given up while a page may take the volume away leaves nothing behind", async () => {
  const locks = await siteWithDisk()
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const over = new AbortController()
  const next = holdVolume(VOLUME, over.signal, locks.manager("next"))
  next.catch(() => {})
  const page = pageThatLooks(locks, async () => {
    locks.exit("disk")
    await settled()
    over.abort(new Error("no longer wanted"))
    await expect(next).rejects.toThrow("no longer wanted")
    expect(locks.entries("next")).toBe(0)
  })
  await freeVolume(VOLUME, LIFE, page)
  expect(locks.heldNames()).toEqual([])
})
test("a page that waits again behind the same disk Worker doesn't ask who has which lock, and neither does one that finds nobody after it", async () => {
  const locks = await siteWithDisk()
  const giveBack = await holdVolume(VOLUME, undefined, locks.manager("disk"))
  const line = new VolumeLine(VOLUME, locks.manager("page"))
  for (let i = 0; i < 3; i++) {
    const over = new AbortController()
    const waiting = line.whenLeft(LIFE, over.signal)
    await settled()
    expect(locks.entries("page")).toBe(WAITS)
    over.abort(new Error("nobody looks at the page"))
    await expect(waiting).rejects.toThrow("nobody looks at the page")
  }
  const waiting = line.whenLeft(LIFE, new AbortController().signal)
  await settled()
  await giveBack()
  await waiting
  expect([locks.queries, locks.entries("page")]).toEqual([1, 0])
})
type Wait = (locks: FakeLocks, signal?: AbortSignal) => Promise<unknown>
const WAITERS: readonly { readonly who: string; readonly wait: Wait }[] = [
  {
    who: "a page in line",
    wait: (locks, signal = new AbortController().signal) =>
      new VolumeLine(VOLUME, locks.manager("next"), ASK_AGAIN_MS).whenLeft(LIFE, signal),
  },
  {
    who: "a disk Worker in line",
    wait: (locks, signal) =>
      holdVolume(VOLUME, signal, locks.manager("next"), undefined, ASK_AGAIN_MS),
  },
]
/** The volume's owner is a page with the disk Worker "disk". */
async function siteWithOwner(): Promise<FakeLocks> {
  const locks = await siteWithDisk()
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  return locks
}
const asksNoMore = async (locks: FakeLocks): Promise<void> => {
  const asked = locks.requested.length
  await Bun.sleep(3 * ASK_AGAIN_MS)
  expect(locks.requested.length).toBe(asked)
}
test.each(WAITERS)(
  "$who ends no kept page that is still saving, gets the volume of one that was stopped with it, and asks no more after that",
  async ({ wait }) => {
    const locks = await siteWithOwner()
    const waiting = wait(locks)
    await settled()
    keepForGoingBack(locks, ["owner", "disk"])
    await Bun.sleep(3 * ASK_AGAIN_MS)
    expect(locks.holder(LOCK)).toBe("disk")
    holdStopped(VOLUME, locks.manager("owner"))
    await waiting
    expect([locks.entries("owner"), locks.entries("disk")]).toEqual([0, 0])
    await asksNoMore(locks)
  },
)
test.each(WAITERS)("$who leaves no question open, and stops when it gives up", async ({ wait }) => {
  const locks = await siteWithOwner()
  const over = new AbortController()
  // This one goes on, so no question ends it.
  holdStopped(VOLUME, locks.manager("owner"))
  const waiting = wait(locks, over.signal)
  await Bun.sleep(3 * ASK_AGAIN_MS)
  expect(locks.queued(`stopped:${VOLUME}`)).toEqual([])
  over.abort(new Error("no longer wanted"))
  await expect(waiting).rejects.toThrow("no longer wanted")
  await asksNoMore(locks)
  expect(locks.entries("next")).toBe(0)
})
test("two pages of the same volume can both say that they were stopped", async () => {
  const locks = new FakeLocks()
  for (const page of ["one", "other"]) holdStopped(VOLUME, locks.manager(page))
  await settled()
  expect(locks.queued(`stopped:${VOLUME}`)).toEqual([])
  expect([locks.entries("one"), locks.entries("other")]).toEqual([1, 1])
})
test("a page that goes on says no more that it was stopped, also when the browser's answer comes only then", async () => {
  const tasks = new HeldTasks()
  const locks = new FakeLocks(tasks)
  const goOn = holdStopped(VOLUME, locks.manager("owner"))
  expect([locks.heldNames(), tasks.clients]).toEqual([[`stopped:${VOLUME}`], ["owner"]])
  goOn()
  tasks.run("owner")
  await settled()
  expect(locks.heldNames()).toEqual([])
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
    await page.request(name, options, use)
    if (!options.steal) return
    // It hears of no answer about what it takes.
    taken.push(name)
    await goOn.promise
  }
  const freeing = freeVolume(VOLUME, LIFE, { ...page, request: request as LockManager["request"] })
  await settled()
  expect(taken).toEqual([LOCK, expect.stringMatching(/^turn:/)])
  expect(locks.heldNames().toSorted()).toEqual([lifeLock(LIFE), OWNER, `taking:${VOLUME}`])
  goOn.resolve()
  await freeing
})

const FILE_NAME = `${VOLUME}.1234`
/** The volume's owner is the disk Worker "disk" of the page "owner", with an open file. */
async function siteWithPage(): Promise<{ locks: FakeLocks; page: string }> {
  const locks = new FakeLocks()
  const page = newPageLife()
  await holdLock(locks.manager("owner"), page)
  await holdLock(locks.manager("disk"), lifeLock(page))
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  await holdFile(FILE_NAME, locks.manager("disk"))
  return { locks, page }
}
const folderWith = (hasFile: () => Promise<boolean>): FolderLook => ({
  hasAny: hasFile,
  has: hasFile,
})
const GONE = folderWith(() => Promise.resolve(false))
const waitAs = (
  locks: FakeLocks,
  name: string,
  folder: FolderLook | undefined,
  unwanted?: AbortSignal,
): Promise<GiveBack> =>
  holdVolume(VOLUME, unwanted, locks.manager(name), undefined, ASK_AGAIN_MS, folder)
/** Longer than a disk Worker waits before it takes a volume that nobody needs. */
const FREED_MS = 2000
test("a disk Worker in line gets the volume of one that the browser never ends once that one's page and file are gone", async () => {
  const { locks, page } = await siteWithPage()
  // The page was loaded again before the next one asks.
  locks.exit("owner")
  const asked: string[] = []
  const folder: FolderLook = {
    ...GONE,
    has: async (path) => {
      asked.push(path)
      return false
    },
  }
  expect(await isVolumeLeft(VOLUME, locks.manager("next"), folder)).toBe(true)
  const giveBack = await waitAs(locks, "next", folder)
  expect([locks.holder(LOCK), asked]).toEqual(["next", [FILE_NAME, FILE_NAME]])
  // The old one keeps the others. Only its turn is over, so pages hear that it has the volume no more.
  expect([locks.holder(OWNER), locks.holder(lifeLock(page))]).toEqual(["disk", "disk"])
  await giveBack()
  expect(locks.entries("next")).toBe(0)
})
test("a disk Worker in line takes nothing while the owner's page is there, asks who that is only once, and hears when it is gone", async () => {
  const { locks } = await siteWithPage()
  const next = waitAs(locks, "next", GONE)
  await Bun.sleep(FREED_MS)
  expect([locks.holder(LOCK), locks.queries]).toEqual(["disk", 1])
  locks.exit("owner")
  await next
  expect(locks.holder(LOCK)).toBe("next")
})
test("a disk Worker without a page keeps its volume as long as the site has its file, and gives it back itself", async () => {
  const { locks } = await siteWithPage()
  locks.exit("owner")
  let looks = 0
  const next = waitAs(
    locks,
    "next",
    folderWith(async () => ++looks > 0),
  )
  await Bun.sleep(FREED_MS)
  // It looks again only after a pause, and asks nobody who has the volume.
  expect([locks.holder(LOCK), looks, locks.queries]).toEqual(["disk", 1, 0])
  // It has done its last save.
  locks.exit("disk")
  await next
  expect(locks.holder(LOCK)).toBe("next")
})
test("one that has no file yet keeps its volume too", async () => {
  const locks = new FakeLocks()
  await holdLock(locks.manager("disk"), lifeLock(newPageLife()))
  await holdVolume(VOLUME, undefined, locks.manager("disk"))
  expect(await isVolumeLeft(VOLUME, locks.manager("next"), GONE)).toBe(false)
  // The file of another volume says nothing.
  await holdFile(`other.${FILE_NAME}`, locks.manager("disk"))
  expect(await isVolumeLeft(VOLUME, locks.manager("next"), GONE)).toBe(false)
})
test("one that is no longer wanted asks nobody, whatever its look says by then", async () => {
  const { locks } = await siteWithPage()
  locks.exit("owner")
  const over = new AbortController()
  const looked = Promise.withResolvers<boolean>()
  const next = waitAs(
    locks,
    "next",
    folderWith(() => looked.promise),
    over.signal,
  )
  await Bun.sleep(LOOKED_MS)
  over.abort(new Error("no longer wanted"))
  await expect(next).rejects.toThrow("no longer wanted")
  looked.resolve(false)
  await Bun.sleep(FREED_MS)
  expect([locks.queries, locks.holder(LOCK), locks.entries("next")]).toEqual([0, "disk", 0])
})
test("a disk Worker in line whose own site was cleared waits no longer, and leaves nothing behind", async () => {
  const { locks } = await siteWithPage()
  locks.exit("owner")
  const next = waitAs(
    locks,
    "next",
    folderWith(() => Promise.reject(new SiteCleared())),
  )
  await expect(next).rejects.toThrow(SiteCleared)
  await settled()
  expect([locks.holder(LOCK), locks.entries("next")]).toEqual(["disk", 0])
})
test("of two disk Workers in line behind one that nobody needs, the first gets the volume and keeps it", async () => {
  const { locks } = await siteWithPage()
  const first = waitAs(locks, "first", GONE)
  await locks.whenQueued(LOCK)
  const second = waitAs(locks, "second", GONE)
  locks.exit("owner")
  const giveBack = await first
  await Bun.sleep(FREED_MS)
  expect(locks.holder(LOCK)).toBe("first")
  await giveBack()
  await second
  expect(locks.holder(LOCK)).toBe("second")
})
/** Chromium ends every page that it keeps for going back at the question who has which lock. */
test("nobody asks who has the volume while the site has a file of it, and one that can't look never asks", async () => {
  const { locks } = await siteWithPage()
  const there = folderWith(() => Promise.resolve(true))
  const over = new AbortController()
  const waiting = [there, undefined].map((folder, i) =>
    waitAs(locks, `next${i}`, folder, over.signal).catch(() => "over"),
  )
  for (const folder of [there, undefined])
    expect(await isVolumeLeft(VOLUME, locks.manager("refused"), folder)).toBe(false)
  await Bun.sleep(FREED_MS)
  expect(locks.queries).toBe(0)
  over.abort()
  expect(await Promise.all(waiting)).toEqual(["over", "over"])
})
test("a disk Worker in line takes nothing when the site has the owner's file after all", async () => {
  const { locks } = await siteWithPage()
  locks.exit("owner")
  const next = waitAs(locks, "next", { ...GONE, has: () => Promise.resolve(true) })
  await Bun.sleep(FREED_MS)
  expect(locks.holder(LOCK)).toBe("disk")
  locks.exit("disk")
  await next
})
/** WebKit does so to a page that it suspends. */
test("a request that the browser refuses once is made again, and ends no wait", async () => {
  const { locks } = await siteWithPage()
  locks.exit("owner")
  const refused = new Set<string>()
  locks.refuse = (name) => {
    const [kind = ""] = name.split(":")
    if (!["page-", "taking", "disk"].some((start) => kind.startsWith(start)) || refused.has(kind))
      return false
    refused.add(kind)
    return true
  }
  locks.queryFailures = 1
  await waitAs(locks, "next", GONE)
  expect([locks.holder(LOCK), refused.has("taking"), locks.queryFailures]).toEqual([
    "next",
    true,
    0,
  ])
})
