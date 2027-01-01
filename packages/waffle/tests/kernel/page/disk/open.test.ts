/** How a disk Worker comes by a volume that somebody else may still have. */
import { expect, spyOn, test } from "bun:test"
import { FakeLocks } from "../../../../../../tools/waffle-sim/origin/locks.ts"
import {
  HandoffStorage,
  lockOf,
  lookFirst,
  openOwn,
  openThere,
  takeAgain,
  takeVolume,
  type VolumeLock,
} from "../../../../kernel/page/disk-open.ts"
import { Busy } from "../../../../kernel/page/disk-messages.ts"
import { ToldFile } from "../../../../kernel/page/disk-progress.ts"
import { DiskRefusal } from "../../../../kernel/page/disk-trouble.ts"
import { Errno } from "../../../../vfs/errno.ts"
import {
  type DiskFile,
  type Directory,
  SiteCleared,
  type SiteStorage,
} from "../../../../store/disk/disk-file.ts"
import { MountOver } from "../../../../store/disk/disk-loop.ts"
import type { Databases } from "../../../../store/database.ts"
import { lifeLock } from "../../../../store/disk/disk-watch.ts"
import { newPageLife } from "../../../../store/page-life.ts"
import { type Sign, type SignBook, SiteSign } from "../../../../store/disk/site-sign.ts"
import { holdLock } from "../../../../store/disk/web-locks.ts"
import { keepForGoingBack } from "../../../store/disk/kept-pages.ts"
import { MemoryFile } from "../../../store/memory-file.ts"
import { FileState } from "../../../../kernel/tables/store.ts"

const NEVER = 60_000
const SOON = 5
const VOLUME = "one"
const LOCK = `volume:${VOLUME}`
const [QUOTA, USED] = [1000, 300]
const giveBack = (): Promise<void> => Promise.resolve()
const reasonOf = (work: Promise<unknown>): Promise<unknown> =>
  work.then(
    () => undefined,
    (error: unknown) => error,
  )
const codeOf = async (work: Promise<unknown>): Promise<unknown> => {
  const reason = await reasonOf(work)
  if (!(reason instanceof DiskRefusal)) return reason
  const { trouble } = reason
  return "errno" in trouble ? trouble.errno : trouble.code
}

/** Somebody has it until `release`. */
function lockThatIsTaken(isTaken = true): VolumeLock & { release(): void } {
  const free = Promise.withResolvers<() => Promise<void>>()
  if (!isTaken) free.resolve(giveBack)
  return {
    take(late, unwanted) {
      const over = unwanted ? AbortSignal.any([late, unwanted]) : late
      over.addEventListener("abort", () => free.reject(over.reason))
      return free.promise
    },
    isTaken: () => Promise.resolve(isTaken),
    isLeft: () => Promise.resolve(false),
    tellFile: () => Promise.resolve(),
    answered: () => Bun.sleep(0),
    release: () => free.resolve(giveBack),
  }
}
function toldStages(): { readonly told: string[]; readonly tell: (stage: string) => void } {
  const told: string[] = []
  return { told, tell: (stage) => told.push(stage) }
}

test("the browser's locks say at once that a volume is free, or that somebody has it", async () => {
  // A browser gives each answer in a task of its own.
  const locks = new FakeLocks({ post: (_client, answer) => void setTimeout(answer) })
  const { told, tell } = toldStages()
  const taking = (page: string, onBusy: Busy) =>
    takeVolume(lockOf(VOLUME, locks.manager(page)), { onBusy, reloadGraceMs: 0 }, tell)
  const first = await taking("first", Busy.Wait)
  expect(told).toEqual([])
  expect(await codeOf(taking("second", Busy.Error))).toBe("WORKSPACE_BUSY")
  const second = taking("second", Busy.Wait)
  await first()
  await (
    await second
  )()
  expect([told, locks.heldNames()]).toEqual([["lock-waiting"], []])
})
/** A disk Worker that the browser never ends has the volume, and `isThere` says whether the site still has its file. */
async function takenFrom(goneNames: readonly string[], isThere: () => Promise<boolean>) {
  const locks = new FakeLocks()
  const page = newPageLife()
  await holdLock(locks.manager("owner"), page)
  await holdLock(locks.manager("disk"), lifeLock(page))
  const patience = { onBusy: Busy.Error, reloadGraceMs: 0 }
  const lock = (name: string): VolumeLock =>
    lockOf(VOLUME, locks.manager(name), { hasAny: isThere, has: isThere })
  await takeVolume(lock("disk"), patience, () => {})
  await lock("disk").tellFile(`${VOLUME}.1234`)
  for (const name of goneNames) locks.exit(name)
  const code = await codeOf(takeVolume(lock("next"), patience, () => {}))
  return { code, holder: locks.holder(LOCK), hasAsked: locks.queries > 0 }
}
const FREE = { code: undefined, holder: "next" }
const BUSY = { code: "WORKSPACE_BUSY", holder: "disk" }
/** Chromium ends the pages that it keeps for going back when somebody asks who has which lock. */
const ASKED = { hasAsked: true }
const NOT_ASKED = { hasAsked: false }
test.each([
  { gone: ["owner"], isThere: false, is: { ...FREE, ...ASKED } },
  { gone: ["disk", "owner"], isThere: true, is: { ...FREE, ...NOT_ASKED } },
  // It may still be saving.
  { gone: ["owner"], isThere: true, is: { ...BUSY, ...NOT_ASKED } },
  { gone: [], isThere: false, is: { ...BUSY, ...ASKED } },
])(
  "a volume is not busy once the page and the file of its disk Worker are gone, or that Worker, and who has it is asked only without a file: %p",
  async ({ gone, isThere, is }) => {
    expect(await takenFrom(gone, () => Promise.resolve(isThere))).toEqual(is)
  },
)
test("who waits for a volume and is from before the clear itself hears that, and takes nothing", async () => {
  const { code, holder } = await takenFrom(["owner"], () => Promise.reject(new SiteCleared()))
  expect(code).toBeInstanceOf(SiteCleared)
  expect(holder).toBe("disk")
})
test("two that wait both get the volume of a kept page that ends when the second one comes", async () => {
  const locks = new FakeLocks()
  const taking = (page: string) =>
    takeVolume(
      lockOf(VOLUME, locks.manager(page)),
      { onBusy: Busy.Wait, reloadGraceMs: 0 },
      () => {},
    )
  await taking("kept")
  const first = taking("first")
  await locks.whenQueued(`volume:${VOLUME}`)
  keepForGoingBack(locks, ["kept"])
  const second = taking("second")
  await (
    await first
  )()
  await (
    await second
  )()
  expect(locks.heldNames()).toEqual([])
})
test("a free volume is taken, and nobody is told of a wait", async () => {
  const { told, tell } = toldStages()
  const patience = { onBusy: "error", reloadGraceMs: NEVER } as const
  expect(await takeVolume(lockThatIsTaken(false), patience, tell)).toBe(giveBack)
  expect(told).toEqual([])
})
test("one that somebody has is refused at once, or after the time that a reload takes", async () => {
  const { told, tell } = toldStages()
  const refuse = (reloadGraceMs: number): Promise<unknown> =>
    codeOf(takeVolume(lockThatIsTaken(), { onBusy: "error", reloadGraceMs }, tell))
  expect(await refuse(0)).toBe("WORKSPACE_BUSY")
  expect(told).toEqual([])
  expect(await refuse(SOON)).toBe("WORKSPACE_BUSY")
  expect(told).toEqual(["lock-waiting"])
})
test.each([
  { onBusy: "wait", reloadGraceMs: 0 },
  { onBusy: "error", reloadGraceMs: NEVER },
] as const)("%p waits until its owner is gone", async (patience) => {
  const { told, tell } = toldStages()
  const lock = lockThatIsTaken()
  const taking = takeVolume(lock, patience, tell)
  await Bun.sleep(SOON)
  expect(told).toEqual(["lock-waiting"])
  lock.release()
  expect(await taking).toBe(giveBack)
})

test("a volume that became free while the page stood still is not refused", async () => {
  // The browser runs the timer first, and only then gives out the lock.
  const taken = lockThatIsTaken()
  const free = lockThatIsTaken(false)
  let asked = 0
  const lock: VolumeLock = {
    take: (...ends) => (asked++ === 0 ? taken : free).take(...ends),
    isTaken: () => Promise.resolve(false),
    isLeft: taken.isLeft,
    tellFile: taken.tellFile,
    answered: taken.answered,
  }
  const patience = { onBusy: "error", reloadGraceMs: SOON } as const
  expect(await takeVolume(lock, patience, () => {})).toBe(giveBack)
})

test.each([
  { onBusy: "wait", reloadGraceMs: 0 },
  { onBusy: "error", reloadGraceMs: NEVER },
] as const)("%p ends when it is given up, and that is no refusal", async (patience) => {
  const over = new AbortController()
  const lock = lockThatIsTaken()
  const taking = codeOf(takeVolume(lock, patience, () => {}, over.signal))
  await Bun.sleep(SOON)
  over.abort("given up")
  expect(await taking).toBe("given up")
})
test("that is so also when it waits once more, because the volume was free as its time ran out", async () => {
  const over = new AbortController()
  const [first, second] = [lockThatIsTaken(), lockThatIsTaken()]
  const again = Promise.withResolvers<void>()
  let asked = 0
  const lock: VolumeLock = {
    take: (...ends) => {
      if (asked++ === 0) return first.take(...ends)
      again.resolve()
      return second.take(...ends)
    },
    isTaken: () => Promise.resolve(false),
    isLeft: first.isLeft,
    tellFile: first.tellFile,
    answered: first.answered,
  }
  const patience = { onBusy: "error", reloadGraceMs: SOON } as const
  const taking = codeOf(takeVolume(lock, patience, () => {}, over.signal))
  await again.promise
  over.abort("given up")
  expect(await taking).toBe("given up")
})
/** A page looks who has the volume, to take it from its own disk Worker. It has no time until `goOn`. */
async function siteWithLookingPage() {
  const locks = new FakeLocks()
  const page = locks.manager("page")
  const looks = Promise.withResolvers<void>()
  const time = Promise.withResolvers<() => unknown>()
  void page.request(`taking:${VOLUME}`, async () => {
    looks.resolve()
    return (await time.promise)()
  })
  await looks.promise
  return { locks, page, goOn: time.resolve }
}
const HURRIED = [
  { onBusy: "error", reloadGraceMs: 0 },
  { onBusy: "error", reloadGraceMs: SOON },
] as const
test.each(HURRIED)(
  "%p gets a volume that nobody has, although a page that may take it away stands still",
  async (patience) => {
    const { locks } = await siteWithLookingPage()
    await takeVolume(lockOf(VOLUME, locks.manager("disk")), patience, () => {})
    expect(locks.holder(LOCK)).toBe("disk")
  },
)
test.each(HURRIED)("%p gets a volume that such a page has just taken from it", async (patience) => {
  const { locks, page, goOn } = await siteWithLookingPage()
  const taking = takeVolume(lockOf(VOLUME, locks.manager("disk")), patience, () => {})
  // Long after its time is over.
  await Bun.sleep(10 * SOON)
  goOn(() => page.request(LOCK, { steal: true }, () => undefined))
  const giveVolumeBack = await taking
  expect(locks.holder(LOCK)).toBe("disk")
  await giveVolumeBack()
  expect(locks.heldNames()).toEqual([])
})
test("whoever wants a volume back does not get it from another owner, unless that one goes at once", async () => {
  const { signal } = new AbortController()
  const lock = lockThatIsTaken()
  const taking = takeAgain("v", signal, lock)
  lock.release()
  expect(await taking).toBe(giveBack)
  const refused = await reasonOf(takeAgain("v", signal, lockThatIsTaken()))
  expect(refused).toBeInstanceOf(MountOver)
  expect((refused as MountOver).state).toBe(FileState.CHANGED)
})

class Named extends Error {
  constructor(override readonly name: string) {
    super(`browser says ${name}`)
  }
}
/** The browser's storage, with one folder. `refusals` are what it says before it opens a file. */
class Site implements SiteStorage, Directory {
  readonly names: string[] = []
  opened = 0
  /** What somebody has asked for, one after the other. */
  readonly asked: ("folder" | "file")[] = []
  /** After each time that the browser has refused a file. */
  onRefused = (): void => {}
  listingFails: Error | undefined
  constructor(readonly refusals: string[] = []) {}

  getDirectory(): Promise<Directory> {
    this.asked.push("folder")
    return Promise.resolve(this)
  }
  estimate(): Promise<{ quota: number; usage: number }> {
    return Promise.resolve({ quota: QUOTA, usage: USED })
  }
  isSameEntry(other: Directory): Promise<boolean> {
    return Promise.resolve(other === this)
  }
  async *keys(): AsyncIterable<string> {
    if (this.listingFails) throw this.listingFails
    yield* this.names
  }
  getDirectoryHandle(): Promise<never> {
    return Promise.reject(new Error("this site has no folders"))
  }
  getFileHandle(name: string): Promise<{ createSyncAccessHandle(): Promise<DiskFile> }> {
    if (!this.names.includes(name)) this.names.push(name)
    return Promise.resolve({ createSyncAccessHandle: () => this.openFile() })
  }
  removeEntry(name: string): Promise<void> {
    this.names.splice(this.names.indexOf(name), 1)
    return Promise.resolve()
  }
  private openFile(): Promise<DiskFile> {
    this.asked.push("file")
    const refusal = this.refusals.shift()
    if (refusal !== undefined) {
      this.onRefused()
      return Promise.reject(new Named(refusal))
    }
    this.opened++
    return Promise.resolve(new MemoryFile())
  }
}
const noRoot = (error: Error): SiteStorage => ({
  getDirectory: () => Promise.reject(error),
  estimate: () => Promise.reject(error),
})
const HELD = "NoModificationAllowedError"
const LOST = "InvalidStateError"
const patient = (handoffTimeoutMs: number) =>
  ({ onBusy: "error", reloadGraceMs: 0, handoffTimeoutMs }) as const
const NO_SIGN = Promise.resolve(undefined)
const openIn = (site: SiteStorage, handoffMs: number, tell: (stage: string) => void) =>
  openOwn({ sign: NO_SIGN })("one", patient(handoffMs), tell, lockThatIsTaken(false), site)

/** The volume was there before. */
function siteWithFile(refusals: string[]): Site {
  const site = new Site(refusals)
  site.names.push("one.0")
  return site
}
test("a file that its last owner has for a moment longer is waited for, and that is told once", async () => {
  const { told, tell } = toldStages()
  // WebKit has only the second word for it.
  const site = siteWithFile([HELD, HELD, LOST])
  const { file } = await openIn(site, NEVER, tell)
  expect(told).toEqual(["lock-acquired", "storage-handoff"])
  expect(site.opened).toBe(1)
  expect(file.getSize()).toBe(0)
})
test("an erasure reports each handoff retry without repeating the startup stage", async () => {
  const site = siteWithFile([HELD, HELD, HELD])
  const { told, tell } = toldStages()
  let retries = 0
  const patience = { ...patient(NEVER), onRetry: () => retries++ }
  const { file } = await openThere()(VOLUME, patience, tell, lockThatIsTaken(false), site)
  expect(retries).toBe(3)
  expect(told).toEqual(["lock-acquired", "storage-handoff"])
  file?.close()
})
test("the file is opened only once the browser has answered about the site's sign", async () => {
  const site = new Site()
  const finding = Promise.withResolvers<undefined>()
  const own = openOwn({ sign: finding.promise })
  const opening = own("one", patient(0), () => {}, lockThatIsTaken(false), site)
  await Bun.sleep(1)
  expect(site.opened).toBe(0)
  finding.resolve(undefined)
  await opening
  expect(site.opened).toBe(1)
})
test("a volume is opened only in the site's folder from before the first lock", async () => {
  const site = siteWithFile([])
  const own = openOwn({ root: Promise.resolve(new Site()), sign: NO_SIGN })
  const opening = own("one", patient(0), () => {}, lockThatIsTaken(false), site)
  await expect(opening).rejects.toBeInstanceOf(SiteCleared)
  expect(site.opened).toBe(0)
})
test("a clear that comes just before the file is made is told as one, also without a sign", async () => {
  const site = new Site()
  const root = await site.getDirectory()
  site.getFileHandle = () => {
    site.getDirectory = () => Promise.resolve(new Site())
    return Promise.reject(new Named("NotFoundError"))
  }
  const own = openOwn({ root: Promise.resolve(root), sign: NO_SIGN })
  const opening = own("one", patient(0), () => {}, lockThatIsTaken(false), site)
  await expect(opening).rejects.toBeInstanceOf(SiteCleared)
})
test("the first look is over when the site's folder is there, or when it failed", async () => {
  const site = new Site()
  const folder = Promise.withResolvers<Directory>()
  site.getDirectory = () => folder.promise
  let isOver = false
  const looking = lookFirst(site).then((look) => {
    isOver = true
    return look.root
  })
  await Bun.sleep(1)
  expect(isOver).toBe(false)
  folder.resolve(site)
  expect(await looking).toBe(site)
  const { root } = await lookFirst(noRoot(new Named("SecurityError")))
  await expect(root).rejects.toBeInstanceOf(DiskRefusal)
})
const signOf = (text: string): Sign => ({ text, madeAt: 0 })
const book = (read: () => Promise<Sign>): SignBook => ({ read, close: () => {} })
const ended = async (): Promise<never> => Promise.reject(new Named(LOST))
/** The site's sign after the browser has ended the connection to it, with this text in the database now. */
const signWith = (text: string): Promise<SiteSign> =>
  Promise.resolve(
    new SiteSign(async () => book(async () => signOf(text)), {
      book: book(ended),
      sign: signOf("first"),
    }),
  )
test.each([
  { step: "the site's folder", site: noRoot(new Named("NotFoundError")) },
  { step: "the file", site: new Site([LOST, LOST]) },
])("when $step fails, the site's sign says whether everything was cleared", async ({ site }) => {
  const opening = async (text: string): Promise<unknown> => {
    const own = openOwn({ sign: signWith(text) })
    return own("one", patient(0), () => {}, lockThatIsTaken(false), site)
  }
  await expect(opening("second")).rejects.toBeInstanceOf(SiteCleared)
  await expect(opening("first")).rejects.not.toBeInstanceOf(SiteCleared)
})
/**
 * The site's sign until `clear`. Then the connection to its database has ended. The browser says once that there is no database any
 * more, and gives no answer after that. So whoever asks again hears of no clear, and because the sign is young, the folder has to tell.
 */
function signUntilClear() {
  let isCleared = false
  let looks = 0
  const sign = { text: "first", madeAt: Date.now() }
  const kept = book(async () => (isCleared ? ended() : sign))
  const lookAgain = (): Promise<undefined> =>
    looks++ === 0 ? Promise.resolve(undefined) : new Promise(() => {})
  const found = new SiteSign(lookAgain, { book: kept, sign }, SOON)
  return { sign: Promise.resolve(found), clear: () => void (isCleared = true) }
}
const OPENINGS = [
  { what: "a start", opening: openOwn },
  { what: "an erasure", opening: openThere },
] as const
test.each(OPENINGS)(
  "$what that waits for a file asks for nothing more once the site was cleared",
  async ({ opening }) => {
    const site = siteWithFile([HELD, HELD, HELD])
    const { sign, clear } = signUntilClear()
    const root = site.getDirectory()
    let asked = 0
    site.onRefused = () => {
      if (site.refusals.length > 0) return
      clear()
      asked = site.asked.length
    }
    const open = opening({ root, sign })
    const file = open(VOLUME, patient(NEVER), () => {}, lockThatIsTaken(false), site)
    await expect(file).rejects.toBeInstanceOf(SiteCleared)
    expect(asked).toBeGreaterThan(0)
    expect(site.asked.length).toBe(asked)
  },
)
test.each(OPENINGS)(
  "$what doesn't list the site's folder when the site was cleared since that was compared",
  async ({ opening }) => {
    const site = siteWithFile([])
    const { sign, clear } = signUntilClear()
    const root = site.getDirectory()
    let isListed = false
    site.isSameEntry = () => {
      clear()
      return Promise.resolve(true)
    }
    site.keys = async function* () {
      isListed = true
      yield* site.names
    }
    const file = opening({ root, sign })(VOLUME, patient(0), () => {}, lockThatIsTaken(false), site)
    await expect(file).rejects.toBeInstanceOf(SiteCleared)
    expect(isListed).toBe(false)
  },
)
test.each(OPENINGS)(
  "$what doesn't ask for a file when the site was cleared since that was listed",
  async ({ opening }) => {
    const site = siteWithFile([])
    const { sign, clear } = signUntilClear()
    const root = site.getDirectory()
    const getFileHandle = spyOn(site, "getFileHandle")
    site.keys = async function* () {
      clear()
      yield* site.names
    }
    const file = opening({ root, sign })(VOLUME, patient(0), () => {}, lockThatIsTaken(false), site)
    await expect(file).rejects.toBeInstanceOf(SiteCleared)
    expect(getFileHandle).not.toHaveBeenCalled()
  },
)
test.each(OPENINGS)("$what doesn't wait for a site's sign that is late", async ({ opening }) => {
  const site = siteWithFile([])
  const silent = { open: () => ({}), databases: () => new Promise(() => {}) }
  const sign = SiteSign.find(silent as unknown as Databases)
  const isAnswered = sign.then((late) => late?.isKept()).then(() => "the sign")
  const open = opening({ root: site.getDirectory(), sign })
  const file = open(VOLUME, patient(0), () => {}, lockThatIsTaken(false), site)
  expect(await Promise.race([isAnswered, file.then(() => "the file")])).toBe("the file")
})
test("a start that waits for the volume's lock asks for no file once the site was cleared", async () => {
  const site = siteWithFile([])
  const { sign, clear } = signUntilClear()
  const root = site.getDirectory()
  const lock = lockThatIsTaken()
  const patience = { ...patient(NEVER), onBusy: Busy.Wait }
  const file = openOwn({ root, sign })(VOLUME, patience, () => {}, lock, site)
  await Bun.sleep(SOON)
  clear()
  lock.release()
  await expect(file).rejects.toBeInstanceOf(SiteCleared)
  expect(site.asked).toEqual(["folder"])
})
test("a clear that breaks off the look for the site's folder doesn't end the start", async () => {
  const site = new Site()
  const folder = site.getDirectory()
  let isBrokenOff = false
  site.getDirectory = () => {
    if (isBrokenOff) return folder
    isBrokenOff = true
    return Promise.reject(new Named("AbortError"))
  }
  await openIn(site, 0, () => {})
  expect(site.opened).toBe(1)
})
test("how much more the site may store reaches whoever saves the volume", async () => {
  const { file } = await openIn(new Site(), 0, () => {})
  const told = new ToldFile(file, () => {})
  expect(await told.bytesLeft()).toBe(QUOTA - USED)
})
test("a file that stays taken ends the start, with the browser's own word", async () => {
  const site = siteWithFile(Array.from({ length: 1000 }, () => HELD))
  const reason = await reasonOf(openIn(site, SOON, () => {}))
  expect(reason).toBeInstanceOf(DiskRefusal)
  expect((reason as DiskRefusal).trouble).toMatchObject({
    code: "STORAGE_HANDOFF_TIMEOUT",
    detail: { name: HELD, message: `browser says ${HELD}`, file: site.names[0]! },
  })
})
test("once the volume is open, a file that is taken is an error like any other", async () => {
  const site = new Site([HELD])
  const storage = new HandoffStorage(site, 0, () => {})
  storage.started()
  const entry = await (await storage.getDirectory()).getFileHandle("one")
  expect((await reasonOf(entry.createSyncAccessHandle())) as Error).toMatchObject({ name: HELD })
})
test("whoever gives a file up while its last owner still has it is not kept waiting, and doesn't open it later", async () => {
  const site = siteWithFile([])
  const opened = await openIn(site, NEVER, () => {})
  const file = new ToldFile(opened.file, () => {})
  file.close()
  site.refusals.push(...Array.from({ length: 1000 }, () => HELD))
  const over = new AbortController()
  const opening = reasonOf(file.reopen(over.signal))
  await Bun.sleep(SOON)
  over.abort("given up")
  expect(await opening).toBe("given up")
  site.refusals.length = 0
  await Bun.sleep(SOON)
  expect(site.opened).toBe(1)
  expect(await file.reopen()).toBe(true)
})
test("a browser without this storage, and one that lost track of it, are told apart", async () => {
  expect(await codeOf(openIn(noRoot(new Named("SecurityError")), 0, () => {}))).toBe(
    "STORAGE_UNAVAILABLE",
  )
  const lost = new Site()
  lost.listingFails = new Named(LOST)
  expect(await codeOf(openIn(lost, 0, () => {}))).toBe("STORAGE_RESTART_REQUIRED")
})
test.each(["SecurityError", "NotAllowedError", "UnknownError", "TypeError"])(
  "a browser that answers %s for the site's folder has no storage for it",
  async (name) => {
    expect(await codeOf(openIn(noRoot(new Named(name)), 0, () => {}))).toBe("STORAGE_UNAVAILABLE")
  },
)
test.each(["AbortError", "NotReadableError", "QuotaExceededError"])(
  "%s for the site's folder says nothing of what the site may have",
  async (name) => {
    const error = new Named(name)
    expect(await codeOf(openIn(noRoot(error), 0, () => {}))).toBe(error)
  },
)
test("a browser without a way to open files, and one that denies it, are not asked again", async () => {
  const site = new Site()
  site.getFileHandle = () => Promise.resolve({} as never)
  expect(await codeOf(openIn(site, NEVER, () => {}))).toBe("STORAGE_UNAVAILABLE")
  const denied = new Site(["NotAllowedError"])
  expect(await codeOf(openIn(denied, NEVER, () => {}))).toBe("STORAGE_UNAVAILABLE")
  expect(denied.opened).toBe(0)
})
test("a volume whose names can't be read is a disk that failed", async () => {
  const site = new Site()
  site.listingFails = new Named("NotReadableError")
  expect(await codeOf(openIn(site, 0, () => {}))).toBe(Errno.EIO)
})
test("a folder that Firefox refuses to list without an error is a disk that failed, and no clear", async () => {
  const site = new Site()
  const refuses = { next: (): Promise<never> => Promise.reject() }
  spyOn(site, "keys").mockReturnValue({ [Symbol.asyncIterator]: () => refuses })
  const reason = await reasonOf(openIn(site, 0, () => {}))
  expect(reason).toBeInstanceOf(DiskRefusal)
  const message = "volume one: the browser refused the site's files and gave no reason"
  expect((reason as DiskRefusal).trouble).toEqual({ errno: Errno.EIO, message })
})
test("a new file that can't be opened has no other owner, so the browser's storage is broken", async () => {
  const { told, tell } = toldStages()
  const broken = new Site(Array.from({ length: 1000 }, () => LOST))
  expect(await codeOf(openIn(broken, NEVER, tell))).toBe("STORAGE_RESTART_REQUIRED")
  expect(told).toEqual(["lock-acquired"])
  // WebKit's process for storage may be starting again.
  const slow = new Site([LOST, LOST])
  await openIn(slow, NEVER, tell)
  expect(slow.opened).toBe(1)
})
