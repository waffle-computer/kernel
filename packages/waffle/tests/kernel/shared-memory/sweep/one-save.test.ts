/** Mapped files and ordinary changes that the disk gets in the same save, also on a full device. */
import { afterAll, afterEach, expect, mock, spyOn, test } from "bun:test"
import { ENOSPC } from "../../../../core/control/errno.ts"
import { isAllSaved } from "../../../../kernel/page/own-disk.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { FileState, Head } from "../../../../kernel/tables/store.ts"
import { fileState, letGo, letGoOnceSaved, takeBack } from "../../../../store/disk/disk-hold.ts"
import type { SharedDisk } from "../../../../store/disk/disk.ts"
import { ROOT_BLOCKS, SEGMENT_BLOCKS } from "../../../../store/disk/space.ts"
import { lastChange } from "../../../../store/disk/unsaved.ts"
import type { MemoryFile } from "../../../store/memory-file.ts"
import { Core } from "../../core/builds.ts"
import { unlink } from "../../core/programs.ts"
import { chooseForFile } from "../../scene.ts"
import {
  AFTER,
  ALL_PLAIN,
  BEFORE,
  blocksOf,
  CHANGE,
  changePlainFiles,
  type Found,
  isThere,
  KEEP,
  mapMany,
  type MappedOne,
  PLAIN,
  plainFiles,
  REMOVE,
  reopened,
  reopenedNow,
  writePlainFiles,
} from "./beside.ts"
import { PAGE, PIECE, STORE_PAGE } from "./fixture.ts"
import { LARGE, Loop, slowClock } from "./loop.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
/** A page that is left gets no second save after the first of these, and is gone before the end of the second. */
const SLOW_FLUSHES = [130, 300]
const NO_FLUSH = 0

let loop: Loop
afterEach(async () => {
  mock.restore()
  await loop?.end()
})
const saysAllSaved = (): boolean => isAllSaved({ w: loop.w, at: loop.scene.world.at })
async function isClosed(): Promise<void> {
  await loop.until("the file is closed", () => fileState(loop.w) === FileState.CLOSED)
}

interface Beside {
  readonly count: number
  readonly size: number
  readonly pages?: number
  /** Before the disk is quiet. */
  readonly prepare?: () => void | Promise<void>
  /** Usually the volume has had the time to set aside all that it wants to. */
  readonly aside?: () => void
}
/** Mapped bytes wait beside ordinary files. */
async function beside({
  count,
  size,
  pages,
  prepare = () => {},
  aside = () => loop.setAside(),
}: Beside): Promise<MappedOne[]> {
  loop = new Loop(pages === undefined ? {} : { pages })
  writePlainFiles(loop)
  const all = await mapMany(loop, { count, size })
  await prepare()
  aside()
  return all
}
/** Leaves the page with these changes, and answers what the next mount finds. */
async function left(flushMs = NO_FLUSH, leave = letGo): Promise<Found> {
  loop.slowFlush(slowClock(), flushMs)
  leave(loop.w)
  loop.start()
  await isClosed()
  mock.restore()
  return reopenedNow(loop)
}
function hasBoth(found: Found, all: readonly MappedOne[]): void {
  expect(plainFiles(found)).toEqual(ALL_PLAIN)
  for (const one of all) expect(isThere(found, one)).toBe(true)
  expect(found.problems()).toEqual([])
  expect(loop.stored.failures).toEqual([])
  expect(saysAllSaved()).toBe(true)
}

for (const flushMs of SLOW_FLUSHES) {
  inRust(`with flushes of ${flushMs} ms, a page that is left saves both in one save`, async () => {
    const all = await beside({ count: 1, size: PAGE })
    changePlainFiles(loop)
    const { saves } = loop
    const found = await left(flushMs)
    hasBoth(found, all)
    expect(loop.saves).toBe(saves + 1)
  })
  inRust(`the same with ${flushMs} ms for a page that has just come back`, async () => {
    const all = await beside({ count: 1, size: PAGE })
    letGo(loop.w)
    loop.start()
    await isClosed()
    takeBack(loop.w)
    await loop.until("the file is back", () => fileState(loop.w) === FileState.OPEN)
    changePlainFiles(loop)
    for (const { part, value } of all) loop.scene.write(part, 0, value)
    const { saves } = loop
    loop.slowFlush(slowClock(), flushMs)
    letGo(loop.w)
    await isClosed()
    mock.restore()
    hasBoth(reopenedNow(loop), all)
    expect(loop.saves).toBe(saves + 1)
  })
}

inRust("a mapped file that is held keeps no other one out of that save", async () => {
  const all = await beside({ count: 2, size: PAGE })
  const [held, other] = all as [MappedOne, MappedOne]
  const busy = await loop.other(held.part)
  expect(busy(Busy.Take)).toBe(0)
  changePlainFiles(loop)
  const found = await left(SLOW_FLUSHES[0])
  expect(plainFiles(found)).toEqual(ALL_PLAIN)
  expect([isThere(found, held), isThere(found, other)]).toEqual([false, true])
  expect(saysAllSaved()).toBe(false)
  expect(found.problems()).toEqual([])
})

/** A longer save could be cut off, and the ordinary change with it. */
inRust("an ordinary change shares its save with 1 MiB of mapped bytes at most", async () => {
  const all = await beside({ count: 1, size: LARGE, pages: 1024 })
  changePlainFiles(loop)
  const { file } = loop.stored.volume
  let written = 0
  let first: number | undefined
  const write = file.write.bind(file)
  file.write = (from, options) => {
    written += from.length
    return write(from, options)
  }
  const flush = file.flush.bind(file)
  file.flush = () => {
    first ??= written
    flush()
  }
  hasBoth(await left(), all)
  expect(first! / PIECE).toBeGreaterThan(SEGMENT_BLOCKS / 4)
  expect(first! / PIECE).toBeLessThan((2 * SEGMENT_BLOCKS) / 4)
})

const ROOM = "/open/room"
const LATER = "/open/later"
/** Ordinary files find places where this one was. */
const withRoom = (): void => loop.savePages(ROOM, 1, 4 * PLAIN)
function freeRoom(): void {
  expect(unlink(loop.stored.volume.h, ROOM)).toBe(0)
  loop.settleSpace()
}
/** The device is full, and the volume doesn't know it. */
async function onFullDevice(many: Beside, isAsideThere = true): Promise<MappedOne[]> {
  const all = await quietOnFullDevice(many, isAsideThere)
  changePlainFiles(loop)
  return all
}
async function quietOnFullDevice(many: Beside, isAsideThere = true): Promise<MappedOne[]> {
  const all = await beside({ ...many, prepare: withRoom })
  freeRoom()
  many.aside?.()
  loop.fillDevice(isAsideThere)
  expect(loop.w[Head.FULL]).toBe(0)
  return all
}

inRust("a full device takes both in one save where something was written before", async () => {
  const all = await onFullDevice({ count: 1, size: PAGE })
  const commits = loop.w[Head.COMMITS]!
  hasBoth(await left(SLOW_FLUSHES[0]), all)
  expect(loop.w[Head.COMMITS]).toBe(commits + 1)
})

/** Only what a commit itself needs on a full device is there: the rest of the log's segments, and the reserve. */
const onlyForLog = (): void => {
  const { log, space } = loop.stored.disk
  loop.setAsideUntil(() => log.isAheadWritten && space.isReserveWritten)
}
inRust("mapped files get no more places than the full device has beside the change", async () => {
  const [one] = await quietOnFullDevice({ count: 1, size: LARGE / 2, aside: onlyForLog })
  expect(unlink(loop.stored.volume.h, REMOVE)).toBe(0)
  const { space } = loop.stored.disk
  expect(space.certain).toBeGreaterThan(PLAIN)
  expect(space.certain).toBeLessThan(LARGE / 2 / STORE_PAGE)
  expect(space.free).toBeGreaterThan(LARGE / 2 / STORE_PAGE)
  const found = await left(SLOW_FLUSHES[0])
  expect(plainFiles(found)).toEqual({ keep: BEFORE, change: BEFORE, remove: undefined })
  expect(isThere(found, one!)).toBe(false)
  const all = found.bytes(one!.path, one!.size)!
  expect(all[0]).toBe(one!.value)
  expect(found.problems()).toEqual([])
})

inRust("without what a commit needs on a full device, ordinary changes go first", async () => {
  await beside({ count: 1, size: PAGE, prepare: withRoom, aside: () => {} })
  freeRoom()
  const { disk } = loop.stored
  const { log, space } = disk
  loop.setAsideUntil(() => log.isAheadWritten)
  expect([space.isReserveWritten, space.certain > PLAIN]).toEqual([false, true])
  changePlainFiles(loop)
  const { loader } = disk
  expect(loader.placesForMapped()).toBeUndefined()
  expect(disk.commit()).toBe(0)
  loop.setAsideUntil(() => space.isReserveWritten)
  loop.writePages(CHANGE, BEFORE, PLAIN)
  // As if the log had gone on in a segment that nothing was written to.
  const block = (log.ahead.at(-1)! + 1) * SEGMENT_BLOCKS - 1
  space.written.delete(block)
  expect(loader.placesForMapped()).toBeUndefined()
  expect(disk.commit()).toBe(0)
  space.written.add(block)
  loop.writePages(CHANGE, AFTER, PLAIN)
  expect(loader.placesForMapped()).toBeGreaterThan(0)
})

inRust(
  "a device that refuses mapped bytes has the ordinary change with the first flush",
  async () => {
    await onFullDevice({ count: 1, size: LARGE / 2 }, false)
    const { file } = loop.stored.volume
    const flush = file.flush.bind(file)
    let first: MemoryFile | undefined
    file.flush = () => {
      flush()
      first ??= file.crashed(() => false)
    }
    const { latest } = await left()
    expect(plainFiles(reopened(first!))).toEqual(ALL_PLAIN)
    // The mapped file has changed later, and nobody may take that for saved.
    const change = lastChange({ w: loop.w, at: loop.scene.world.at }, "")
    expect(change.saved).toBe(latest)
    expect(change.time).toBeGreaterThan(latest)
  },
)

inRust("changes from after those that are saved alone are saved once there is room", async () => {
  const disk = await sealedOnFullDevice()
  expect(disk.commit()).toBe(-ENOSPC)
  expect(plainFiles(reopenedNow(loop))).toEqual(ALL_PLAIN)
  loop.makeRoom()
  expect(disk.commit()).toBe(0)
  const found = reopenedNow(loop)
  expect(plainFiles(found)).toEqual({ ...ALL_PLAIN, keep: undefined })
  expect(found.plain(LATER, 4 * PLAIN)).toBe(AFTER)
  expect(found.blocks).toBe(blocksOf(disk))
  expect(found.problems()).toEqual([])
})

/** A device that refuses the mapped bytes has written the ordinary changes, and this comes after them. */
async function sealedOnFullDevice(): Promise<SharedDisk> {
  await onFullDevice({ count: 1, size: PAGE }, false)
  const { disk } = loop.stored
  expect(disk.loader.placesForMapped()).toBeGreaterThan(0)
  expect(unlink(loop.stored.volume.h, KEEP)).toBe(0)
  loop.writePages(LATER, AFTER, 4 * PLAIN)
  return disk
}
/** From now on some writes are refused, for as long as `isRefusing` says so. */
function refuse(isRefusing: (from: Uint8Array, at: number) => boolean): void {
  const { file } = loop.stored.volume
  const write = file.write.bind(file)
  file.write = (from, options) => {
    if (isRefusing(from, options.at))
      throw new DOMException("no space left on device", "QuotaExceededError")
    return write(from, options)
  }
}
/** What the disk has said is saved. */
const told = ({ log }: SharedDisk): unknown => ({
  commits: loop.w[Head.COMMITS],
  latest: lastChange({ w: loop.w, at: loop.scene.world.at }, "").saved,
  group: log.group,
})

inRust(
  "a file that ends between the two parts of such a save has nothing told as saved",
  async () => {
    const all = await beside({ count: 1, size: PAGE })
    changePlainFiles(loop)
    const { disk } = loop.stored
    const before = told(disk)
    let isRefusing = false
    refuse(([first]) => isRefusing && first === AFTER)
    loop.onLoad = () => {
      loop.onLoad = () => {}
      isRefusing = true
      loop.loseFile()
    }
    letGo(loop.w)
    loop.start()
    await isClosed()
    expect(isRefusing && disk.isRefused).toBe(true)
    expect(told(disk)).toEqual(before)
    isRefusing = false
    takeBack(loop.w)
    await loop.until("the file is back", () => fileState(loop.w) === FileState.OPEN)
    letGo(loop.w)
    await isClosed()
    hasBoth(reopenedNow(loop), all)
  },
)

inRust("when the log refuses the ordinary changes too, all of them still wait", async () => {
  const disk = await sealedOnFullDevice()
  const before = told(disk)
  const { ahead } = disk.log
  let isRefusing = true
  refuse((_, at) => isRefusing && ahead.includes(Math.floor(at / STORE_PAGE / SEGMENT_BLOCKS)))
  expect(disk.commit()).toBe(-ENOSPC)
  expect(told(disk)).toEqual(before)
  isRefusing = false
  loop.makeRoom()
  expect(disk.commit()).toBe(0)
  const found = reopenedNow(loop)
  expect(plainFiles(found)).toEqual({ ...ALL_PLAIN, keep: undefined })
  expect(found.plain(LATER, 4 * PLAIN)).toBe(AFTER)
  expect(found.blocks).toBe(blocksOf(disk))
  expect(found.problems()).toEqual([])
})

inRust(
  "when the flush of the ordinary changes alone fails, they aren't told as saved",
  async () => {
    spyOn(console, "error").mockImplementation(() => {})
    const disk = await sealedOnFullDevice()
    const { commits, latest, group } = told(disk) as {
      commits: number
      latest: bigint
      group: number
    }
    const { file } = loop.stored.volume
    let groupThen = 0
    file.flush = () => {
      groupThen ||= disk.log.group
      throw new DOMException("the disk has gone", "InvalidStateError")
    }
    expect(disk.commit()).toBeLessThan(0)
    expect(loop.w[Head.FAILED]).not.toBe(0)
    // It was in the log already, and nothing came after it.
    expect(groupThen).toBe(group + 1)
    expect(told(disk)).toEqual({ commits, latest, group: group + 1 })
    expect(saysAllSaved()).toBe(false)
  },
)

inRust("the ordinary changes alone wait for the log as every other commit", async () => {
  const disk = await sealedOnFullDevice()
  const { log } = disk
  const ready = disk.flushes + 2
  // As after a group so large that the next one may not come yet.
  log.isReady = (flushes) => flushes >= ready
  let refusals = 1
  refuse((_, at) => at < ROOT_BLOCKS * STORE_PAGE && refusals-- > 0)
  const append = log.append.bind(log)
  const flushes: number[] = []
  log.append = (...group) => {
    flushes.push(disk.flushes)
    append(...group)
  }
  // What the first of these commits has given up is room for the second one.
  expect(disk.commit()).toBe(0)
  expect(refusals).toBeLessThan(1)
  expect(flushes.length).toBe(2)
  expect(flushes[0]).toBeGreaterThanOrEqual(ready)
  expect(plainFiles(reopenedNow(loop))).toEqual({ ...ALL_PLAIN, keep: undefined })
})

inRust("once the flush of such a save has failed, nothing more is written", async () => {
  spyOn(console, "error").mockImplementation(() => {})
  await beside({ count: 1, size: PAGE })
  changePlainFiles(loop)
  const { file } = loop.stored.volume
  const write = file.write.bind(file)
  let isBroken = false
  let later = 0
  file.write = (from, options) => {
    if (isBroken) later++
    return write(from, options)
  }
  file.flush = () => {
    isBroken = true
    throw new DOMException("the disk has gone", "InvalidStateError")
  }
  const commits = loop.w[Head.COMMITS]!
  letGo(loop.w)
  loop.start()
  await isClosed()
  expect(loop.w[Head.FAILED]).not.toBe(0)
  expect([later, loop.w[Head.COMMITS]]).toEqual([0, commits])
  expect(saysAllSaved()).toBe(false)
})

for (const leave of [letGo, letGoOnceSaved])
  for (const size of [PAGE, LARGE / 2])
    inRust(
      `a full device without what was set aside takes the ordinary change: ${leave.name}, ${size} bytes`,
      async () => {
        const all = await onFullDevice({ count: 2, size }, false)
        loop.slowFlush(slowClock(), NO_FLUSH)
        leave(loop.w)
        loop.start()
        const isTried = (): boolean =>
          fileState(loop.w) === FileState.CLOSED || loop.stored.failures.length > 0
        await loop.until("everything was tried", isTried)
        letGo(loop.w)
        await isClosed()
        mock.restore()
        const found = reopenedNow(loop)
        expect(plainFiles(found)).toEqual(ALL_PLAIN)
        const isAllThere = all.map((one) => isThere(found, one)).every(Boolean)
        expect(saysAllSaved()).toBe(isAllThere)
        expect(found.problems()).toEqual([])
      },
    )

for (const isAsideThere of [true, false])
  inRust(
    `whenever the power goes in such a save, each file is old or new, on a full device ${isAsideThere ? "with" : "without"} what was set aside`,
    async () => {
      const all = await onFullDevice({ count: 1, size: 4 * PAGE }, isAsideThere)
      const { file } = loop.stored.volume
      const moments: MemoryFile[] = []
      const flush = file.flush.bind(file)
      file.flush = () => {
        for (const keep of [() => false, () => true, (s: number) => s % 2 === 0])
          moments.push(file.crashed(keep))
        flush()
      }
      await left()
      expect(moments.length).toBeGreaterThan(0)
      for (const moment of moments) {
        const found = reopened(moment)
        for (const one of all) isThere(found, one)
        expect(found.plain(KEEP)).toBe(BEFORE)
        // One commit has both.
        expect([
          [BEFORE, BEFORE],
          [AFTER, undefined],
        ]).toContainEqual([found.plain(CHANGE), found.plain(REMOVE)])
        expect(found.problems()).toEqual([])
      }
    },
  )
