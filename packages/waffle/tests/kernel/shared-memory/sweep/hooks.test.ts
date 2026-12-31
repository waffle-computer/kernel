/** Mapped files in the disk Worker's real loop, with the program and the page in the same thread. */
import { afterAll, afterEach, expect, spyOn, test } from "bun:test"
import { ENOSPC } from "../../../../core/control/errno.ts"
import { isAllSaved } from "../../../../kernel/page/own-disk.ts"
import { Busy } from "../../../../kernel/shared-memory/calls.ts"
import { hasUnsavedParts } from "../../../../kernel/shared-memory/sweep/rows.ts"
import { pause } from "../../../../kernel/shared-memory/sweep/steps.ts"
import { mappedStorage } from "../../../../kernel/shared-memory/sweep/worker.ts"
import {
  fileState,
  isClosed,
  letGo,
  letGoOnceSaved,
  takeBack,
} from "../../../../store/disk/disk-hold.ts"
import { hasUnsaved } from "../../../../store/disk/unsaved.ts"
import { Answer } from "../../core.ts"
import { FileState, Head } from "../../../../kernel/tables/store.ts"
import { Core } from "../../core/builds.ts"
import { chooseForFile } from "../../scene.ts"
import { PAGE, PartState, PIECE, STORE_PAGE } from "./fixture.ts"
import { HOLD_MS, isWhole, LARGE, Loop } from "./loop.ts"
import { OTHER } from "./stored.ts"

const chosen = await chooseForFile(afterAll)
const inRust = test.skipIf(chosen === Core.TYPESCRIPT)
const RETRY_MS = 5000
/** What has failed is tried again after this long when somebody asks. */
const ASKED_RETRY_MS = 250
const SOON_MS = ASKED_RETRY_MS + 50
/** Fewer places than the files need that are to have no room. */
const FREE_FOR_SOME = 700
/** The longest wait of a save for something that others do. */
const LAST_WAIT_MS = 100

let loop: Loop
afterEach(() => loop?.end())

inRust(
  "a sync waits for bytes that are only in a buffer, although no file has changed",
  async () => {
    loop = new Loop()
    const { mapping } = await loop.mapped(PAGE)
    expect(loop.ask()).toBe(0)
    loop.scene.write(mapping.part, 8, 201)
    const ticket = loop.ask()
    loop.start()
    expect(await loop.hears(ticket)).toBe(0)
    expect(loop.savedFor(ticket)(8)).toBe(201)
    expect(hasUnsavedParts({ w: loop.w, at: loop.scene.world.at })).toBe(false)
  },
)

inRust("the loop saves and frees a part once nobody maps it, without a sync", async () => {
  loop = new Loop()
  const { scene } = loop
  const { fd, mapping } = await loop.mapped(PAGE)
  loop.start()
  await pause()
  scene.write(mapping.part, 12, 201)
  scene.unmap(mapping)
  mappedStorage(scene.core, scene.program).sweep()
  expect(scene.state(mapping.part)).toBe(PartState.Full)
  await scene.isBack()
  expect(scene.read(fd, 12)).toBe(201)
  await loop.until("the disk has it", () => loop.stored.saved(12) === 201)
})

/** A large mapping whose first save has failed, because its file found no room. By now there is some. */
async function failedOnce(): Promise<{ part: number; failedAt: number }> {
  loop = new Loop()
  const { mapping } = await loop.mapped(LARGE)
  loop.stored.writeAll(mapping, 90)
  loop.isFull = true
  loop.start()
  expect(await loop.hears(loop.ask())).toBe(ENOSPC)
  loop.isFull = false
  return { part: mapping.part, failedAt: performance.now() }
}

inRust("what has failed isn't tried before its time when another file is saved", async () => {
  await failedOnce()
  const { looks, scene, w } = loop
  scene.open(OTHER)
  await loop.until("it is saved", () => !hasUnsaved({ w, at: scene.world.at }))
  expect(loop.looks).toBe(looks)
})

inRust(
  "a sync hears why a mapped file was not saved, and the next one doesn't wait for the retry",
  async () => {
    const { part, failedAt } = await failedOnce()
    const ticket = loop.ask()
    expect(await loop.hears(ticket)).toBe(0)
    expect(performance.now() - failedAt).toBeLessThan(RETRY_MS)
    isWhole(loop.savedFor(ticket), 90)
    expect(loop.stored.failures).toHaveLength(1)
    expect(loop.scene.isDirty(part)).toBe(false)
  },
)

inRust("a disk that stays full says so to each sync, until there is room", async () => {
  await failedOnce()
  loop.isFull = true
  for (let i = 0; i < 3; i++) expect(await loop.hears(loop.ask())).toBe(ENOSPC)
  loop.isFull = false
  const ticket = loop.ask()
  expect(await loop.hears(ticket)).toBe(0)
  isWhole(loop.savedFor(ticket), 90)
})

inRust("the last save doesn't wait for the retry either", async () => {
  const { failedAt } = await failedOnce()
  letGoOnceSaved(loop.w)
  await loop.until("the file is closed", () => fileState(loop.w) === FileState.CLOSED)
  expect(performance.now() - failedAt).toBeLessThan(RETRY_MS)
  isWhole(loop.stored.saved, 90)
})

inRust(
  "a sync ends although others have the buffer again and again, and so does one from meanwhile",
  async () => {
    loop = new Loop()
    const { scene, stored } = loop
    const { mapping } = await loop.mapped(LARGE)
    stored.writeAll(mapping, 90)
    const hold = await loop.contend(mapping.part)
    let rooms = 0
    let later = 0
    loop.onRoom = () => {
      // The save has the first piece already.
      if (++rooms === 3) {
        scene.write(mapping.part, 5, 99)
        later = loop.ask()
      }
      hold()
    }
    const ticket = loop.ask()
    loop.start()
    expect(await loop.hears(ticket)).toBe(0)
    isWhole(loop.savedFor(ticket), 90)
    expect(await loop.hears(later)).toBe(0)
    expect(loop.savedFor(later)(5)).toBe(99)
  },
)

for (const { what, prepare } of [
  { what: "a small cache", prepare: async () => {} },
  {
    what: "a small cache while others have the buffer again and again",
    prepare: async (part: number) => void (loop.onRoom = await loop.contend(part)),
  },
  { what: "a small cache and a buffer that comes late", prepare: async () => loop.delay() },
]) {
  inRust(`the last save of a large mapping gets through with ${what}`, async () => {
    loop = new Loop()
    const { stored, w, scene } = loop
    const { mapping } = await loop.mapped(LARGE)
    expect(LARGE / STORE_PAGE).toBeGreaterThan(2 * stored.volume.at.pages)
    stored.writeAll(mapping, 91)
    await prepare(mapping.part)
    letGoOnceSaved(w)
    loop.start()
    await loop.until("the file is closed", () => fileState(w) === FileState.CLOSED)
    expect(isAllSaved({ w, at: scene.world.at })).toBe(true)
    isWhole(stored.saved, 91)
    expect(stored.saved(1)).toBe(1)
  })
}

inRust("a page that is left loses nothing of a large mapping once it comes back", async () => {
  loop = new Loop()
  const { stored, w, scene } = loop
  const { mapping } = await loop.mapped(LARGE)
  stored.writeAll(mapping, 92)
  letGo(w)
  loop.start()
  await loop.until("the file is closed", () => fileState(w) === FileState.CLOSED)
  const store = { w, at: scene.world.at }
  // It has little time, so it may not have all. Then it says so.
  if (isAllSaved(store)) isWhole(stored.saved, 92)
  else expect(hasUnsavedParts(store)).toBe(true)
  takeBack(w)
  await loop.until("the file is back", () => !isClosed(w))
  scene.write(mapping.part, 5, 93)
  const ticket = loop.ask()
  expect(await loop.hears(ticket)).toBe(0)
  isWhole(loop.savedFor(ticket), 92)
  expect(loop.savedFor(ticket)(5)).toBe(93)
})

/** Two mapped files. Another Worker has the first one. The second one is larger than the cache, unless `size` says less. */
async function oneIsHeld(size = LARGE, mapMore = async (): Promise<void> => {}) {
  loop = new Loop()
  const { stored } = loop
  const first = (await loop.mapped(PAGE)).mapping
  const second = (await loop.mapped(size, OTHER)).mapping
  expect(first.part).toBeLessThan(second.part)
  loop.scene.write(first.part, 8, 201)
  stored.writeAll(second, 94)
  await mapMore()
  const busy = await loop.other(first.part)
  expect(busy(Busy.Take)).toBe(0)
  /** The disk has the second one, although nobody has let go. */
  const isOtherSaved = async (): Promise<void> => {
    await loop.until("the other file is saved", () => !loop.scene.isDirty(second.part))
    await loop.until("the disk has it", () => stored.savedIn(OTHER)(size - PIECE) === 94)
    isWhole(stored.savedIn(OTHER), 94, size)
  }
  return { second, isOtherSaved, release: () => busy(Busy.Release) }
}
/** As the page ends the disk Worker: it gives it time, and then none. */
async function closesWithoutAll(): Promise<void> {
  const { w, scene, stored } = loop
  letGo(w)
  await loop.until("the file is closed", () => fileState(w) === FileState.CLOSED)
  expect(isAllSaved({ w, at: scene.world.at })).toBe(false)
  expect(stored.saved(8)).toBe(1)
}

inRust("the last save has every file except the one that is held for good", async () => {
  const { isOtherSaved } = await oneIsHeld()
  letGoOnceSaved(loop.w)
  loop.start()
  await isOtherSaved()
  expect(fileState(loop.w)).not.toBe(FileState.CLOSED)
  await closesWithoutAll()
  isWhole(loop.stored.savedIn(OTHER), 94)
})

inRust("a last save that goes on with one from before has what was stored since then", async () => {
  const { second, isOtherSaved } = await oneIsHeld()
  const ticket = loop.ask()
  loop.start()
  await isOtherSaved()
  loop.scene.write(second.part, 5, 95)
  letGoOnceSaved(loop.w)
  await loop.until("the disk has it too", () => loop.stored.savedIn(OTHER)(5) === 95)
  await closesWithoutAll()
  expect(loop.w[Head.SYNC_DONE]! - ticket).toBeLessThan(0)
})

inRust("a sync waits for the file that is held, and the others are saved meanwhile", async () => {
  const { release, isOtherSaved } = await oneIsHeld()
  const ticket = loop.ask()
  loop.start()
  await isOtherSaved()
  await pause(HOLD_MS)
  expect(loop.w[Head.SYNC_DONE]! - ticket).toBeLessThan(0)
  expect(loop.stored.saved(8)).toBe(1)
  expect(release()).toBe(0)
  expect(await loop.hears(ticket)).toBe(0)
  expect(loop.savedFor(ticket)(8)).toBe(201)
})

/** The same, and a sync has found no room for the second one. The Worker that has the first one ends, so it never lets go. */
async function oneIsHeldAndOneFailed(size?: number, fill = (): void => void (loop.isFull = true)) {
  const { second, isOtherSaved, release } = await oneIsHeld(size)
  fill()
  loop.stored.evict()
  loop.ask()
  loop.start()
  await loop.until("the other file has failed", () => loop.stored.failures.length > 0)
  const failedAt = performance.now()
  // As the page ends all Workers before the last save.
  loop.scene.kernel.dismissAll()
  expect(release()).toBe(Answer.BUSY)
  return { second, isOtherSaved, failedAt }
}

inRust(
  "the last save writes a file that has failed once, while an ended Worker has another",
  async () => {
    const { second, isOtherSaved, failedAt } = await oneIsHeldAndOneFailed()
    expect(loop.scene.isDirty(second.part)).toBe(true)
    loop.isFull = false
    letGoOnceSaved(loop.w)
    await isOtherSaved()
    expect(performance.now() - failedAt).toBeLessThan(RETRY_MS / 2)
    expect(loop.stored.failures).toHaveLength(1)
    expect(fileState(loop.w)).not.toBe(FileState.CLOSED)
    await closesWithoutAll()
    isWhole(loop.stored.savedIn(OTHER), 94)
  },
)

inRust("a page that is left still saves what has failed while another file is held", async () => {
  const { second } = await oneIsHeldAndOneFailed(PAGE)
  loop.isFull = false
  await pause(SOON_MS)
  expect(loop.scene.isDirty(second.part)).toBe(true)
  await closesWithoutAll()
  isWhole(loop.stored.savedIn(OTHER), 94, PAGE)
})

/** What has failed gets its next try. */
async function isTriedAgain(): Promise<void> {
  // The present one ends first.
  await pause(LAST_WAIT_MS)
  const { looks } = loop
  const began = performance.now()
  await loop.until("it is tried again", () => loop.looks > looks)
  expect(performance.now() - began).toBeLessThan(RETRY_MS / 2)
}

/** The timers that the sweep starts from now on, and those of them that have not ended. */
function sweepTimers() {
  const live = new Set<number>()
  const start = globalThis.setTimeout
  let started = 0
  const spy = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => {
    if (!new Error().stack?.includes("/sweep/steps.ts")) return start(run, ms)
    const id = started++
    live.add(id)
    return start(() => {
      live.delete(id)
      run()
    }, ms)
  }) as typeof setTimeout)
  return { live, started: () => started, stop: () => spy.mockRestore() }
}

inRust("a disk that stays full gets no more tries once the last save is over", async () => {
  const { second } = await oneIsHeldAndOneFailed(LARGE, () => {
    loop.stored.volume.file.isDiskFull = true
  })
  const timers = sweepTimers()
  try {
    letGoOnceSaved(loop.w)
    await isTriedAgain()
    await isTriedAgain()
    expect(timers.started()).toBeGreaterThan(0)
    await closesWithoutAll()
    expect(loop.scene.isDirty(second.part)).toBe(true)
    await Bun.sleep(2 * LAST_WAIT_MS)
    const { looks } = loop
    const started = timers.started()
    expect(timers.live.size).toBe(0)
    await Bun.sleep(3 * SOON_MS)
    expect([loop.looks, timers.started(), timers.live.size]).toEqual([looks, started, 0])
  } finally {
    timers.stop()
  }
})

inRust(
  "files that a last save has no room for get a try now and then while one is held",
  async () => {
    // The file may not grow in a last save, so it has places for some of them only: three of four pages have none yet.
    const more: number[] = []
    await oneIsHeld(PAGE, async () => {
      for (let i = 0; i < 5; i++) {
        const { mapping } = await loop.mapped(LARGE / 2, `/open/more${i}`, PIECE)
        loop.stored.writeAll(mapping, 95)
        more.push(mapping.part)
      }
      loop.fillTo(FREE_FOR_SOME)
    })
    letGoOnceSaved(loop.w)
    loop.start()
    const { failures } = loop.stored
    const left = (): number => more.filter((part) => loop.scene.isDirty(part)).length
    await loop.until(
      "all that are left have failed",
      () => failures.length > 0 && failures.length === left(),
    )
    const began = performance.now()
    loop.tries.clear()
    await isTriedAgain()
    await isTriedAgain()
    const most = 1 + (performance.now() - began) / ASKED_RETRY_MS
    // The disk is saved about every 10 ms meanwhile.
    for (const saves of loop.tries.values()) expect(saves.size).toBeLessThanOrEqual(most)
    await closesWithoutAll()
  },
)
