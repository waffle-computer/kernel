/** What the last save has room for: mapped files beside ordinary ones, on disks that have less and less. */
import { afterAll, afterEach, expect, mock, test } from "bun:test"
import { isAllSaved } from "../../../../kernel/page/own-disk.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { fileState, letGo, letGoOnceSaved, takeBack } from "../../../../store/disk/disk-hold.ts"
import { hasUnsaved, hasUnsavedInFiles } from "../../../../store/disk/unsaved.ts"
import { openVolume } from "../../../../store/disk/volume.ts"
import { checkDisk } from "../../audit/disk.ts"
import { check } from "../../audit/store.ts"
import { SharedStore } from "../../core.ts"
import { OpenFlag, ROOT_INO } from "../../../../kernel/tables/files.ts"
import { DISK_OWNER } from "../../../../kernel/tables/layout.ts"
import { FileState, Head, layoutOf } from "../../../../kernel/tables/store.ts"
import { Core } from "../../core/builds.ts"
import { unlink } from "../../core/programs.ts"
import { chooseForFile } from "../../scene.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { PAGE, PIECE, STORE_PAGE } from "./fixture.ts"
import { LARGE, Loop, slowClock } from "./loop.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
/** Longer than a failed file waits for its next try. */
const NEXT_TRY_MS = 600
const FIRST_VALUE = 100
const CHANGE = "/open/change"
const REMOVE = "/open/remove"
const KEEP = "/open/keep"
const LATE = Array.from({ length: 12 }, (_, i) => `/open/late${i}`)
/** Each of the ordinary files has so many pages. */
const PLAIN = 10
const [BEFORE, AFTER] = [8, 18]

let loop: Loop
afterEach(async () => {
  mock.restore()
  await loop?.end()
})

interface MappedOne {
  readonly part: number
  readonly path: string
  readonly value: number
  readonly size: number
  /** From one page that is on the disk to the next. */
  readonly step: number
}
interface Many {
  readonly count: number
  readonly size: number
  readonly step?: number
}
/** Mapped files with changes that only their buffers have. */
async function mapMany({ count, size, step = STORE_PAGE }: Many): Promise<MappedOne[]> {
  const all: MappedOne[] = []
  for (let i = 0; i < count; i++) {
    const one = { path: `/open/mapped${i}`, value: FIRST_VALUE + i, size, step }
    const isWhole = step === STORE_PAGE
    const { mapping } = await (isWhole
      ? loop.mappedAsWritten(size, one.path)
      : loop.mapped(size, one.path, step))
    loop.stored.writeAll(mapping, one.value)
    all.push({ ...one, part: mapping.part })
  }
  return all
}

/** What the next mount of that volume finds. */
function reopened(file: MemoryFile = loop.stored.volume.file.crashed(() => false)) {
  const at = layoutOf({ inodes: 4096, dentries: 8192, handles: 32, pages: 1024 })
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK_OWNER + 1, file)
  const store = new SharedStore(memory, at, 1)
  store.loader = disk.loader
  store.actFor(0, 0)
  /** `undefined` without the file. */
  const bytes = (path: string, size: number): Uint8Array | undefined => {
    const handle = store.open(ROOT_INO, path, OpenFlag.READ, 0)
    if (handle < 0) return undefined
    const all = new Uint8Array(size)
    for (let from = 0; from < size; from += STORE_PAGE) {
      const page = all.subarray(from, from + STORE_PAGE)
      if (store.read(handle, page, from) < 0) disk.serveLoads()
      expect(store.read(handle, page, from)).toBe(page.length)
    }
    store.close(handle)
    return all
  }
  return {
    bytes,
    /** Ordinary files with the same value in all of their bytes. */
    plain: (path: string, pages = PLAIN): number | undefined => {
      const all = bytes(path, pages * STORE_PAGE)
      return all?.every((byte) => byte === all[0]) ? all[0] : undefined
    },
    problems: (): string[] => check(store).concat(checkDisk(store, disk)),
  }
}
type Found = ReturnType<typeof reopened>

/** Every byte of a mapped file whose pieces begin with these values. */
function bytesWith(values: readonly number[], step: number): Uint8Array {
  const all = new Uint8Array(values.length * PIECE)
  for (let at = 0; at < all.length; at += step) all.fill(1, at, at + STORE_PAGE)
  for (const [i, value] of values.entries()) all[i * PIECE] = value
  return all
}
/** Whether all of a mapped file is there. Each piece that isn't there has to be whole as it was. */
function isThere({ bytes }: Found, { path, value, size, step }: MappedOne): boolean {
  const all = bytes(path, size)!
  const values = Array.from({ length: size / PIECE }, (_, i) => all[i * PIECE]!)
  expect(Buffer.compare(all, bytesWith(values, step))).toBe(0)
  for (const one of values) expect([1, value]).toContain(one)
  return values.every((one) => one === value)
}

const saysAllSaved = (): boolean => isAllSaved({ w: loop.w, at: loop.scene.world.at })
const isDirty = ({ part }: MappedOne): boolean => loop.scene.isDirty(part)
async function isClosed(): Promise<void> {
  await loop.until("the file is closed", () => fileState(loop.w) === FileState.CLOSED)
}
/** Nobody tries anything any more once the last save is over. */
async function isOver(): Promise<void> {
  await isClosed()
  const { looks, saves } = loop
  await Bun.sleep(NEXT_TRY_MS)
  expect([loop.looks, loop.saves]).toEqual([looks, saves])
}
/** As the page does it: it ends all programs, waits for what can still be saved, and then for nothing more. */
async function lastSave(isTried: () => boolean): Promise<void> {
  letGoOnceSaved(loop.w)
  loop.start()
  await loop.until("each file was tried", isTried)
  letGo(loop.w)
  await isOver()
}

function writePlainFiles(): void {
  for (const path of [KEEP, CHANGE, REMOVE]) loop.savePages(path, BEFORE, PLAIN)
}
/** Not saved yet. */
function changePlainFiles(): void {
  loop.writePages(CHANGE, AFTER, PLAIN)
  expect(unlink(loop.stored.volume.h, REMOVE)).toBe(0)
}
const plainFiles = ({ plain }: Found) => ({
  keep: plain(KEEP),
  change: plain(CHANGE),
  remove: plain(REMOVE),
})
const ALL_PLAIN = { keep: BEFORE, change: AFTER, remove: undefined }

/** Nothing stays behind, and no try has failed. */
function hasAllOf(all: readonly MappedOne[]): void {
  expect(loop.stored.failures).toEqual([])
  expect(saysAllSaved()).toBe(true)
  const found = reopened()
  for (const one of all) expect(isThere(found, one)).toBe(true)
  expect(found.problems()).toEqual([])
}
const WAYS = [
  { who: "a page that is left", leave: letGo },
  { who: "a system that stops", leave: letGoOnceSaved },
]
for (const many of [
  { count: 5, size: 24 * PAGE },
  { count: 15, size: 8 * PAGE },
  { count: 1, size: 104 * PAGE },
]) {
  const what = `${many.count} x ${many.size / (16 * PAGE)} MiB of mapped files`
  for (const { who, leave } of WAYS)
    inRust(`the last save of ${who} has all of ${what}`, async () => {
      loop = new Loop()
      const all = await mapMany(many)
      slowClock()
      leave(loop.w)
      loop.start()
      await isClosed()
      hasAllOf(all)
    })

  inRust(`the last save has all of ${what} while another one is held`, async () => {
    loop = new Loop()
    const held = (await loop.mapped(PAGE)).mapping
    loop.scene.write(held.part, 8, 201)
    const all = await mapMany(many)
    const busy = await loop.other(held.part)
    expect(busy(Busy.Take)).toBe(0)
    await lastSave(() => !all.some(isDirty) && loop.w[Head.COMMITTING] === 0)
    expect(saysAllSaved()).toBe(false)
    const found = reopened()
    for (const one of all) expect(isThere(found, one)).toBe(true)
    expect(found.problems()).toEqual([])
  })
}

// Pages of the cache. The file has far more.
for (const pages of [64, 128, 512]) {
  for (const { who, leave } of WAYS)
    inRust(`the last save of ${who} has all of a file with a cache of ${pages} pages`, async () => {
      loop = new Loop({ pages })
      const all = await mapMany({ count: 1, size: 104 * PAGE })
      slowClock()
      leave(loop.w)
      loop.start()
      await isClosed()
      hasAllOf(all)
    })
}

/** Fewer places than the file has pages, so it needs those that its own saves give back. */
const FEWER = [440, 453, 466, 479, 492, 505, 518]
inRust("a file with fewer free places than pages gets through, and no try fails", async () => {
  for (const free of FEWER) {
    loop = new Loop()
    const all = await mapMany({ count: 1, size: LARGE })
    loop.fillTo(free)
    letGoOnceSaved(loop.w)
    loop.start()
    await isClosed()
    hasAllOf(all)
    await loop.end()
  }
})

// The cache is full of changed pages then, and programs were refused in the last save.
for (const rounds of [1, 2, 3]) {
  inRust(
    `a page that comes back after ${rounds} rounds of its last save goes on with it`,
    async () => {
      loop = new Loop()
      const all = await mapMany({ count: 1, size: 104 * PAGE })
      const last = loop.saves + rounds
      loop.afterSave = () => {
        if (loop.saves === last) takeBack(loop.w)
      }
      slowClock()
      letGo(loop.w)
      loop.start()
      await loop.until("the page is back", () => loop.saves >= last)
      mock.restore()
      await loop.until("the file is saved or has failed", () => {
        return !isDirty(all[0]!) || loop.stored.failures.length > 0
      })
      letGo(loop.w)
      await isClosed()
      hasAllOf(all)
    },
  )
}

/** Three of four pages have no place yet. A file that has one for each of them gets through with far less room than that. */
const FULL = { count: 5, size: 24 * PAGE, step: PIECE }
inRust(
  "with room for only some mapped files, ordinary changes are saved and the rest is reported",
  async () => {
    loop = new Loop()
    writePlainFiles()
    const all = await mapMany(FULL)
    for (const path of LATE) loop.savePages(path, BEFORE, 1)
    loop.fillTo(900)
    changePlainFiles()
    // A full disk still takes each removal. Mapped files may not have more than fits beside it.
    const late = Array.from(LATE)
    loop.afterSave = () => {
      if (late.length === 0 || loop.w[Head.FULL] === 0) return
      expect(unlink(loop.stored.volume.h, late.pop()!)).toBe(0)
    }
    const isTried = (): boolean => loop.stored.failures.length === all.filter(isDirty).length
    const store = { w: loop.w, at: loop.scene.world.at }
    await lastSave(() => isTried() && late.length === 0 && !hasUnsavedInFiles(store))
    const left = all.filter(isDirty)
    expect(left.length).toBeGreaterThan(0)
    expect(left.length).toBeLessThan(all.length)
    expect(saysAllSaved()).toBe(false)
    const found = reopened()
    expect(plainFiles(found)).toEqual(ALL_PLAIN)
    for (const path of LATE) expect(found.plain(path, 1)).toBeUndefined()
    for (const one of all) expect(isThere(found, one)).toBe(!isDirty(one))
    expect(found.problems()).toEqual([])
  },
)

/** A mapped file of which nothing is on the disk, so it gives nothing back while it is saved. */
const NEW_PAGES = 320
/** The commit itself takes a few places, so the limit is a little above. */
const AROUND = [-1, 0, 1, 2, 3, 4, 5, 6]
async function savedWith(more: number): Promise<boolean> {
  loop = new Loop()
  writePlainFiles()
  const { scene, stored, w } = loop
  const [path, size] = ["/open/new", NEW_PAGES * STORE_PAGE]
  const fd = scene.open(path)
  scene.resize(fd, size)
  loop.saveRest()
  const { part, length } = await scene.map(fd, size)
  loop.saveRest()
  loop.fillTo(NEW_PAGES + more)
  const { free } = stored.disk.space
  expect(free).toBe(NEW_PAGES + more)
  for (let at = 0; at < length; at += STORE_PAGE) scene.write(part, at, AFTER)
  letGoOnceSaved(w)
  loop.start()
  await loop.until("it is saved or not", () => !scene.isDirty(part) || stored.failures.length > 0)
  const isSaved = !scene.isDirty(part)
  letGo(w)
  await isClosed()
  expect(saysAllSaved()).toBe(isSaved)
  const found = reopened()
  expect(plainFiles(found)).toEqual({ keep: BEFORE, change: BEFORE, remove: BEFORE })
  const all = found.bytes(path, size)!
  const there = Array.from({ length: NEW_PAGES }, (_, i) => all[i * STORE_PAGE] === AFTER)
  expect(there.every(Boolean)).toBe(isSaved)
  expect(found.problems()).toEqual([])
  await loop.end()
  return isSaved
}
inRust("one place decides whether a mapped file is saved", async () => {
  const saved: boolean[] = []
  for (const more of AROUND) saved.push(await savedWith(more))
  const first = saved.indexOf(true)
  expect(first).toBeGreaterThan(0)
  expect(saved).toEqual(AROUND.map((_, i) => i >= first))
})

/** The device is full, and the volume doesn't know it. An ordinary change fits only where something was before. */
async function onFullDevice(count = 2): Promise<MappedOne[]> {
  loop = new Loop()
  writePlainFiles()
  loop.savePages("/open/room", 1, 4 * PLAIN)
  const all = await mapMany({ count, size: LARGE / 2 })
  expect(unlink(loop.stored.volume.h, "/open/room")).toBe(0)
  loop.settleSpace()
  loop.fillDevice()
  expect(loop.w[Head.FULL]).toBe(0)
  return all
}

inRust(
  "what is changed and removed before the last save is saved on a full device, without the mapped bytes",
  async () => {
    const all = await onFullDevice()
    changePlainFiles()
    await lastSave(() => loop.stored.failures.length === all.length)
    expect(saysAllSaved()).toBe(false)
    const found = reopened()
    expect(plainFiles(found)).toEqual(ALL_PLAIN)
    for (const one of all) expect(isThere(found, one)).toBe(!isDirty(one))
    expect(found.problems()).toEqual([])
  },
)

inRust("a disk that takes nothing at all keeps what it had, and the last save ends", async () => {
  loop = new Loop()
  writePlainFiles()
  const all = await mapMany({ count: 2, size: LARGE / 2 })
  changePlainFiles()
  loop.stored.volume.file.isDiskFull = true
  await lastSave(() => loop.stored.failures.length === all.length)
  expect(saysAllSaved()).toBe(false)
  const found = reopened()
  expect(plainFiles(found)).toEqual({ keep: BEFORE, change: BEFORE, remove: BEFORE })
  for (const one of all) expect(isThere(found, one)).toBe(false)
  expect(found.problems()).toEqual([])
})

// A commit goes through as a whole or not at all. So on such a device a change can be lost that comes while a page is left and that
// shares its commit with more than fits, whether that is of mapped files or of ordinary ones.
for (const more of ["mapped", "ordinary"]) {
  inRust(
    `a change that shares its commit with ${more} bytes that don't fit takes nothing along`,
    async () => {
      const all = await onFullDevice(more === "mapped" ? 2 : 0)
      changePlainFiles()
      const first = loop.saves + 1
      let hasChanged = false
      loop.afterSave = () => {
        if (loop.saves !== first) return
        hasChanged = true
        if (more === "ordinary") loop.writePages("/open/many", AFTER, 170)
        loop.writePages(KEEP, AFTER, PLAIN)
      }
      slowClock()
      letGo(loop.w)
      loop.start()
      await isClosed()
      mock.restore()
      await isOver()
      expect(hasChanged).toBe(true)
      expect(saysAllSaved()).toBe(false)
      const found = reopened()
      // What was there before the page was left is saved. What came meanwhile is not, and it has damaged nothing.
      expect({ ...plainFiles(found), keep: 0 }).toEqual({ ...ALL_PLAIN, keep: 0 })
      expect(found.plain(KEEP)).toBe(BEFORE)
      for (const one of all) isThere(found, one)
      expect(found.problems()).toEqual([])
    },
  )
}

/** So long the first save takes, for a page that is left. Then it gets no second one. */
const TOO_LONG_MS = 1000
/** Longer than the disk Worker needs to work normally again, and shorter than until its next save. */
const BACK_MS = 10
type Clock = ReturnType<typeof slowClock>
const ROUNDS = "between two rounds of its last save"
const ROUNDS_STOP = "between two rounds of its last save, and the system stops"
const SECOND_STOP = "during the second round of its last save, and the system stops"
/** Without mapped files there is only one round. */
const HAS_ROUNDS = new Set([ROUNDS, ROUNDS_STOP, SECOND_STOP])
/** Leaves the page, and lets it come back before the second round, where it changes something and is left again. */
async function leftBetweenRounds(change: () => void, leave: (w: Int32Array) => void) {
  const { sweep } = loop.stored
  const settle = sweep.settle.bind(sweep)
  let isLeft = false
  const isLeftAgain = (): boolean => isLeft
  sweep.settle = (limitMs) => {
    sweep.settle = settle
    takeBack(loop.w)
    change()
    leave(loop.w)
    isLeft = true
    return settle(limitMs)
  }
  letGo(loop.w)
  loop.start()
  await loop.until("the page is left again", isLeftAgain)
}
/** A system that stops goes on for as long as it has time. Here that ends when nothing is left to try. */
async function endTime(): Promise<void> {
  const store = { w: loop.w, at: loop.scene.world.at }
  const isTried = (): boolean => loop.stored.failures.length > 0 || !hasUnsaved(store)
  await loop.until("everything was tried", isTried)
  letGo(loop.w)
}
/** The page has come back after the first save. It is left again before anything else is saved, and in between `change` happens. */
const TWICE: Record<string, (change: () => void, clock: Clock) => Promise<void>> = {
  "and works for a moment": async (change) => {
    const isLeftAgain = afterFirstSave((leave) => {
      takeBack(loop.w)
      setTimeout(() => leave(change), BACK_MS)
    })
    letGo(loop.w)
    loop.start()
    await loop.until("the page is left again", isLeftAgain)
  },
  "before the disk Worker sees that": async (change) => {
    const isLeftAgain = afterFirstSave((leave) => {
      takeBack(loop.w)
      leave(change)
    })
    letGo(loop.w)
    loop.start()
    await loop.until("the page is left again", isLeftAgain)
  },
  [ROUNDS]: (change) => leftBetweenRounds(change, letGo),
  [ROUNDS_STOP]: async (change) => {
    await leftBetweenRounds(change, letGoOnceSaved)
    await endTime()
  },
  [SECOND_STOP]: async (change) => {
    let isLeft = false
    const isLeftAgain = (): boolean => isLeft
    const second = loop.saves + 2
    loop.afterSave = () => {
      if (loop.saves !== second) return
      takeBack(loop.w)
      change()
      letGoOnceSaved(loop.w)
      isLeft = true
    }
    letGo(loop.w)
    loop.start()
    await loop.until("the page is left again", isLeftAgain)
    await endTime()
  },
  "before the disk Worker sees that, and the system stops": async (change) => {
    const isLeftAgain = afterFirstSave(() => {
      takeBack(loop.w)
      change()
      letGoOnceSaved(loop.w)
      return true
    })
    letGo(loop.w)
    loop.start()
    await loop.until("the page is left again", isLeftAgain)
    await endTime()
  },
  "after its file was closed": async (change, clock) => {
    afterFirstSave(() => clock.pass(TOO_LONG_MS))
    letGo(loop.w)
    loop.start()
    await isClosed()
    takeBack(loop.w)
    await loop.until("the file is back", () => fileState(loop.w) === FileState.OPEN)
    change()
    letGo(loop.w)
  },
}
/** Calls it once, after the next save of the disk. The answer tells whether the page was left again. */
function afterFirstSave(then: (leave: (change: () => void) => void) => unknown): () => boolean {
  let isLeft = false
  loop.afterSave = () => {
    loop.afterSave = () => {}
    const leave = (change: () => void): void => {
      change()
      letGo(loop.w)
      isLeft = true
    }
    if (then(leave) === true) isLeft = true
  }
  return () => isLeft
}
/** With so many mapped files a case runs on a full device. In that of `SECOND_STOP` a write would wait for the save that it is made in. */
function mappedOnFull(when: string): readonly number[] {
  if (when === SECOND_STOP) return []
  return HAS_ROUNDS.has(when) ? [2] : [2, 0]
}
for (const [when, leaveTwice] of Object.entries(TWICE)) {
  const leavesTwice = async (): Promise<Found> => {
    const clock = slowClock()
    loop.writePages(KEEP, AFTER, 1)
    await leaveTwice(() => loop.writePages(CHANGE, AFTER, PLAIN), clock)
    await isClosed()
    mock.restore()
    await isOver()
    return reopened()
  }
  for (const count of mappedOnFull(when)) {
    const what = count > 0 ? "mapped bytes" : "nothing else"
    inRust(
      `a page that comes back ${when} keeps its next change on a full device, with ${what}`,
      async () => {
        const all = await onFullDevice(count)
        const found = await leavesTwice()
        expect(found.plain(CHANGE)).toBe(AFTER)
        expect(saysAllSaved()).toBe(count === 0)
        for (const one of all) isThere(found, one)
        expect(found.problems()).toEqual([])
      },
    )
  }
  inRust(`a page that comes back ${when} saves everything on a disk with room`, async () => {
    loop = new Loop()
    writePlainFiles()
    const all = await mapMany({ count: 2, size: LARGE / 2 })
    const found = await leavesTwice()
    expect(found.plain(CHANGE)).toBe(AFTER)
    hasAllOf(all)
  })
}

inRust("a program that goes on writing doesn't keep mapped files from the last save", async () => {
  loop = new Loop()
  writePlainFiles()
  const [one] = await mapMany({ count: 1, size: PAGE })
  loop.writePages(CHANGE, AFTER, 1)
  loop.afterSave = () => loop.writePages(CHANGE, AFTER, 1)
  slowClock()
  letGo(loop.w)
  loop.start()
  await loop.until("the mapped file is saved", () => !isDirty(one!))
  await isClosed()
  expect(isThere(reopened(), one!)).toBe(true)
})

inRust(
  "whenever the power goes in a last save, each file has its old bytes or its new ones",
  async () => {
    loop = new Loop()
    writePlainFiles()
    const [one] = await mapMany({ count: 1, size: LARGE })
    changePlainFiles()
    const { file } = loop.stored.volume
    const moments: MemoryFile[] = []
    const flush = file.flush.bind(file)
    file.flush = () => {
      moments.push(
        file.crashed(() => false),
        file.crashed(() => true),
        file.crashed((s) => s % 2 === 0),
      )
      flush()
    }
    letGoOnceSaved(loop.w)
    loop.start()
    await isClosed()
    expect(saysAllSaved()).toBe(true)
    expect(moments.length).toBeGreaterThan(LARGE / STORE_PAGE / 256)
    for (const moment of moments) {
      const found = reopened(moment)
      isThere(found, one!)
      expect(found.plain(KEEP)).toBe(BEFORE)
      expect([BEFORE, AFTER]).toContain(found.plain(CHANGE)!)
      expect(found.problems()).toEqual([])
    }
  },
)

inRust("a page leaves memory only once a flush has saved it", async () => {
  loop = new Loop()
  const { disk, volume } = loop.stored
  const { loader } = disk as unknown as { loader: Loader }
  const pages = 160
  loop.savePages(CHANGE, BEFORE, pages)
  loop.writePages(CHANGE, AFTER, pages)
  disk.putDown()
  const { evicted } = disk
  const { flushes } = volume.file
  expect(loader.savedRoom(100)).toBeLessThan(0)
  expect([disk.evicted, volume.file.flushes]).toEqual([evicted, flushes])
  expect(loader.placesForMapped()).toBeUndefined()
  expect(reopened().plain(CHANGE, pages)).toBe(BEFORE)
  disk.save(true, true)
  expect(loader.savedRoom(100)).toBe(0)
  expect(disk.evicted).toBeGreaterThan(evicted)
  expect(loader.placesForMapped()).toBeGreaterThan(0)
  expect(reopened().plain(CHANGE, pages)).toBe(AFTER)
})
inRust(
  "pages that wait for the disk already have their places before mapped files get any",
  async () => {
    loop = new Loop()
    const { disk } = loop.stored
    const { loader } = disk as unknown as { loader: Loader }
    const waiting = 100
    loop.savePages(CHANGE, BEFORE, waiting)
    loop.writePages(KEEP, AFTER, 1)
    expect(loader.placesForMapped()).toBeUndefined()
    disk.save(true, true)
    // Mapped files have waited for one commit, and don't wait for this.
    loop.writePages(CHANGE, AFTER, waiting)
    const places = loader.placesForMapped()!
    expect(places).toBeGreaterThan(0)
    expect(places).toBeLessThan(disk.space.free - waiting)
  },
)
interface Loader {
  savedRoom(pages: number): number
  placesForMapped(): number | undefined
}
