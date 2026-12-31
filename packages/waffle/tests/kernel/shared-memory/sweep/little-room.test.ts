/** Mapped files that are saved while the volume's file has few free blocks, or none for programs any more. */
import { afterAll, afterEach, expect, mock, test } from "bun:test"
import { ENOSPC } from "../../../../core/control/errno.ts"
import { FileState, Head } from "../../../../kernel/tables/store.ts"
import { pause } from "../../../../kernel/shared-memory/sweep/steps.ts"
import { fileState, letGo, takeBack } from "../../../../store/disk/disk-hold.ts"
import { Core } from "../../core/builds.ts"
import { unlink } from "../../core/programs.ts"
import { chooseForFile } from "../../scene.ts"
import {
  AFTER,
  BEFORE,
  isThere,
  mapMany,
  type MappedOne,
  plainFiles,
  REMOVE,
  reopenedNow,
  writePlainFiles,
} from "./beside.ts"
import { PAGE, PIECE } from "./fixture.ts"
import { FILLER, LARGE, LAST_WRITABLE, Loop, slowClock } from "./loop.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)

let loop: Loop
afterEach(async () => {
  mock.restore()
  await loop?.end()
})
const isDirty = ({ part }: MappedOne): boolean => loop.scene.isDirty(part)

/** Fewer than one save of mapped files takes otherwise, and enough for the volume itself. With the last one nobody is refused at first. */
const FEW_FREE = [80, 120, 200, LAST_WRITABLE]
/** Mapped files were saved before, while there was room. */
async function fill(free: number): Promise<void> {
  const { mapping } = await loop.mapped(PAGE, "/open/before")
  loop.scene.write(mapping.part, 0, AFTER)
  expect(await loop.stored.commit()).toBe(0)
  if (free < LAST_WRITABLE) loop.fillBelow(free)
  else loop.fillTo(free)
}
/** Three of four pages have no place yet. */
const HOLES = { count: 3, size: LARGE / 2, step: PIECE }
async function filled(free: number, many: Parameters<typeof mapMany>[1]): Promise<MappedOne[]> {
  const all = await mapMany(loop, { ...many, isChanged: false })
  await fill(free)
  for (const { part, value, size } of all) loop.stored.writeAll({ part, length: size }, value)
  return all
}
for (const free of FEW_FREE) {
  inRust(
    `with ${free} free blocks, a sync saves the ordinary changes and says that mapped files have no room`,
    async () => {
      loop = new Loop()
      writePlainFiles(loop)
      const all = await filled(free, HOLES)
      expect(unlink(loop.stored.volume.h, REMOVE)).toBe(0)
      loop.start()
      expect(await loop.hears(loop.ask())).toBe(ENOSPC)
      const found = reopenedNow(loop)
      expect(plainFiles(found)).toEqual({ keep: BEFORE, change: BEFORE, remove: undefined })
      expect(all.some(isDirty)).toBe(true)
      expect(found.problems()).toEqual([])
      // A deletion makes room, and has to get through for that.
      expect(unlink(loop.stored.volume.h, FILLER)).toBe(0)
      expect(await loop.hears(loop.ask())).toBe(0)
      const after = reopenedNow(loop)
      for (const one of all) expect(isThere(after, one)).toBe(true)
      expect(after.problems()).toEqual([])
    },
  )
}

inRust("a sync saves a mapped file with far fewer free blocks than it has pages", async () => {
  loop = new Loop()
  writePlainFiles(loop)
  const [one] = await filled(FEW_FREE[0]!, { count: 1, size: LARGE })
  expect(unlink(loop.stored.volume.h, REMOVE)).toBe(0)
  loop.start()
  expect(await loop.hears(loop.ask())).toBe(0)
  const found = reopenedNow(loop)
  expect(plainFiles(found)).toEqual({ keep: BEFORE, change: BEFORE, remove: undefined })
  expect(isThere(found, one!)).toBe(true)
  expect(found.problems()).toEqual([])
})

/** With such flushes, a turn of the disk Worker is over after a single save. */
const SLOW_FLUSH_MS = 130
inRust(
  "on a nearly full disk, a page that is left doesn't wait until a large file is through",
  async () => {
    loop = new Loop()
    writePlainFiles(loop)
    const [one] = await filled(FEW_FREE[0]!, { count: 1, size: LARGE })
    const { sweep } = loop.stored
    loop.slowFlush(slowClock(), SLOW_FLUSH_MS)
    const first = loop.saves + 1
    loop.afterSave = () => void (loop.saves === first && letGo(loop.w))
    let savesBefore: number | undefined
    let isWaiting = false
    const saveNow = sweep.saveNow.bind(sweep)
    sweep.saveNow = (want, isLast) => {
      if (isLast && savesBefore === undefined) {
        savesBefore = loop.saves - first
        isWaiting = isDirty(one!)
      }
      return saveNow(want, isLast)
    }
    loop.start()
    while (fileState(loop.w) !== FileState.CLOSED) await pause(0)
    mock.restore()
    expect(isWaiting).toBe(true)
    // The one that ends the turn of the loop.
    expect(savesBefore).toBeLessThanOrEqual(1)
    takeBack(loop.w)
    await loop.until("the file is back", () => fileState(loop.w) === FileState.OPEN)
    expect(await loop.hears(loop.ask())).toBe(0)
    expect(isThere(reopenedNow(loop), one!)).toBe(true)
    expect(loop.stored.failures).toEqual([])
  },
)

/** Several times as many as two such files take. */
const SAVES_MOST = 100
inRust(
  "on a nearly full disk, a file that a program stores to without end keeps no other from a sync",
  async () => {
    loop = new Loop()
    writePlainFiles(loop)
    const [one, busy] = await filled(FEW_FREE[0]!, { count: 2, size: LARGE })
    loop.slowFlush(slowClock(), SLOW_FLUSH_MS)
    loop.afterSave = () =>
      loop.stored.writeAll({ part: busy!.part, length: busy!.size }, busy!.value)
    const { saves } = loop
    loop.start()
    const ticket = loop.ask()
    const isAnswered = (): boolean => loop.w[Head.SYNC_DONE]! - ticket >= 0
    while (!isAnswered() && loop.saves - saves < SAVES_MOST) await pause(0)
    mock.restore()
    expect(isAnswered()).toBe(true)
    expect(loop.w[Head.SYNC_ERRNO]).toBe(0)
    expect(isThere(reopenedNow(loop), one!)).toBe(true)
  },
)

inRust("on a nearly full disk, files that nobody maps any more leave room for others", async () => {
  loop = new Loop()
  writePlainFiles(loop)
  const fd = await loop.stored.cold(LARGE / 2, "/open/unmapped", PIECE)
  const mapping = await loop.scene.map(fd, LARGE / 2)
  loop.saveRest()
  await fill(FEW_FREE[1]!)
  loop.stored.writeAll(mapping, AFTER)
  expect(unlink(loop.stored.volume.h, REMOVE)).toBe(0)
  loop.scene.unmap(mapping)
  loop.start()
  await loop.until("it was tried", () => loop.stored.failures.length > 0)
  const ordinary = (): unknown => plainFiles(reopenedNow(loop))
  await loop.until("the removal is saved", () => loop.w[Head.COMMITTING] === 0)
  expect(ordinary()).toEqual({ keep: BEFORE, change: BEFORE, remove: undefined })
})
