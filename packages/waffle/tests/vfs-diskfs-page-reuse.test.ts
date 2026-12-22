import { expect, setDefaultTimeout, test } from "bun:test"
import { STAGE_FLUSH_THRESHOLD_BLOCKS } from "../vfs/shared/staged-publish.js"
import { BLOCK_SIZE, Errno, VfsErrnoError } from "../vfs/index.js"
import { BAD_READ, expectInode, freshBytes, ModelVolume } from "./fixtures/model-volume.ts"
import { accepted, FULL } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

/**
 * A tree page that waits to be saved changes in place, unless something else still reads it as it
 * is: a commit in flight, or a revision pinned after the page was made. A revision pinned before
 * that cannot reach the page.
 */

setDefaultTimeout(SUBPROCESS_TEST_MS)

const F = "f"
/** The files of the copy that made this matter: small, and more than fit one page of any tree. */
const COPIED = 200
const COPIED_BYTES = 2 * BLOCK_SIZE

const page = () => freshBytes(BLOCK_SIZE)

/** A volume without caches, so that every read of a saved block reaches the disk. */
async function volumeWith(name: string, bytes: Uint8Array): Promise<ModelVolume> {
  const volume = await ModelVolume.open({ nodeCacheLimit: 0, dataCacheLimit: 0 })
  await volume.create(name)
  await volume.write(name, bytes)
  return volume
}

/** Whether changing the file leaves the page at the top of the block map where it is. */
async function changesInPlace(
  volume: ModelVolume,
  change = () => volume.write(F, page()),
): Promise<boolean> {
  const before = volume.mapRoot
  await change()
  volume.expectReachablePagesUntouched()
  volume.expectWaitingCounted()
  return volume.mapRoot === before
}

/** Everything a volume must still answer right, whatever happened to it. */
async function expectSound(volume: ModelVolume): Promise<void> {
  volume.expectReachablePagesUntouched()
  volume.expectWaitingCounted()
  await volume.expectAllPinned()
  await volume.expectFiles()
}

/** A save finds no room halfway, and its blocks wait again. */
async function refuseSave(volume: ModelVolume): Promise<void> {
  volume.disk.refusing = true
  expect(await accepted(volume.sync())).toBe(false)
  volume.disk.refusing = false
}

function orders<T>(items: readonly T[]): T[][] {
  if (items.length < 2) return [items.slice()]
  return items.flatMap((first) =>
    orders(items.filter((item) => item !== first)).map((rest) => [first].concat(rest)),
  )
}

test("a revision pinned before a change keeps only the pages that waited then", async () => {
  const volume = await volumeWith(F, page())
  expect(await changesInPlace(volume)).toBe(true)

  await volume.pin(F)
  expect(await changesInPlace(volume)).toBe(false)
  expect(await changesInPlace(volume)).toBe(true)
  expect(await changesInPlace(volume)).toBe(true)

  await volume.pin(F)
  expect(await changesInPlace(volume)).toBe(false)
  expect(await changesInPlace(volume)).toBe(true)
  await expectSound(volume)

  await volume.sync()
  await expectSound(volume)
  await volume.expectSaved()
  await volume.close()
})

test("a revision of saved pages costs one copy of each page a batch changes", async () => {
  const volume = await volumeWith(F, page())
  await volume.sync()
  await volume.pin(F)
  // The first change copies the saved page, as it would without the revision.
  expect(await changesInPlace(volume)).toBe(false)
  expect(await changesInPlace(volume)).toBe(true)
  await volume.sync()
  expect(await changesInPlace(volume)).toBe(false)
  expect(await changesInPlace(volume)).toBe(true)
  await expectSound(volume)
  await volume.close()
})

const SMALL = "small"

/** Files that hold no blocks. A revision of one lists no page, whatever waits. */
const withoutBlocks: Record<string, (volume: ModelVolume) => Promise<void>> = {
  "an empty file": (volume) => volume.create(SMALL),
  "a file too small for blocks": async (volume) => {
    await volume.create(SMALL)
    await volume.write(SMALL, freshBytes(16))
  },
}

/** An older revision that reads waiting pages, and as the newest one a revision that reads none. */
async function pinAround(volume: ModelVolume, makeSmall = withoutBlocks["an empty file"]!) {
  await makeSmall(volume)
  const older = await volume.pin(F)
  return { older, newest: await volume.pin(SMALL) }
}

test.each(Object.entries(withoutBlocks))(
  "a revision of %s holds no page, and hides no older revision",
  async (_name, makeSmall) => {
    const volume = await volumeWith(F, page())
    const { older, newest } = await pinAround(volume, makeSmall)
    expect(await changesInPlace(volume)).toBe(false)
    expect(await changesInPlace(volume)).toBe(true)
    await expectSound(volume)

    volume.release(newest)
    volume.release(older)
    await volume.pin(SMALL)
    expect(await changesInPlace(volume)).toBe(true)
    await volume.pin(F)
    await volume.pin(SMALL)
    expect(await changesInPlace(volume)).toBe(false)
    await expectSound(volume)
    await volume.close()
  },
)

/** Ways for waiting pages to be written, or handed to a commit, and then to wait again. */
const returns: Record<string, (volume: ModelVolume) => Promise<void>> = {
  "a commit was refused": refuseSave,
  "a long copy failed": async (volume) => {
    const stage = await volume.openStage()
    const { disk } = volume
    disk.blocks = disk.used + Math.floor(1.5 * STAGE_FLUSH_THRESHOLD_BLOCKS)
    const copy = freshBytes(5 * STAGE_FLUSH_THRESHOLD_BLOCKS * BLOCK_SIZE)
    const { batches } = disk
    await expect(volume.appendStage(stage, copy)).rejects.toThrow(FULL)
    expect(disk.batches - batches).toBeGreaterThan(1)
    disk.blocks = Number.POSITIVE_INFINITY
  },
}

test.each(Object.entries(returns))(
  "pages that wait again after %s stay as an older revision reads them",
  async (_name, comeBack) => {
    const volume = await volumeWith(F, page())
    await pinAround(volume)
    const { mapRoot } = volume
    await comeBack(volume)
    expect(volume.mapRoot).toBe(mapRoot)
    await expectSound(volume)

    // After a refused commit a volume accepts only changes that need no new blocks.
    expect(await changesInPlace(volume, () => volume.truncate(F, BLOCK_SIZE / 2))).toBe(false)
    expect(await changesInPlace(volume, () => volume.truncate(F, BLOCK_SIZE / 4))).toBe(true)
    await expectSound(volume)
    await volume.sync()
    await volume.expectSaved()
    await expectSound(volume)
    await volume.close()
  },
)

/** Whether a pinned revision still reads the page at the top of the block map. */
function topPageIsPinned(volume: ModelVolume): boolean {
  const pinned = Array.from(volume.state.revisions.pinned.values())
  return pinned.some(({ fileBlocksRoot }) => fileBlocksRoot.pbn === volume.mapRoot)
}

test.each(orders([0, 1, 2, 3]))(
  "revisions of four ages, the newest without blocks, read the same released in order %d %d %d %d",
  async (...order) => {
    const volume = await volumeWith(F, page())
    await volume.create(SMALL)
    const pins = [await volume.pin(F)]
    await changesInPlace(volume)
    pins.push(await volume.pin(F))
    await changesInPlace(volume)
    pins.push(await volume.pin(F))
    pins.push(await volume.pin(SMALL))
    await expectSound(volume)

    for (const index of order) {
      volume.release(pins[index]!)
      const shared = topPageIsPinned(volume)
      expect(await changesInPlace(volume)).toBe(!shared)
      expect(await changesInPlace(volume)).toBe(true)
      await expectSound(volume)
    }
    await volume.sync()
    await volume.expectSaved()
    await volume.close()
  },
)

test("pages a commit is writing stay as they are, and pages made since change in place", async () => {
  const volume = await volumeWith(F, page())
  const root = volume.holdRoot()
  const saving = volume.sync()
  await root.entered.promise

  // No revision reads these pages, only the commit.
  expect(await changesInPlace(volume)).toBe(false)
  expect(await changesInPlace(volume)).toBe(true)
  await volume.pin(F)
  expect(await changesInPlace(volume)).toBe(false)
  expect(await changesInPlace(volume)).toBe(true)
  await volume.pin(F)
  await expectSound(volume)
  await volume.expectSaved()

  root.release.resolve()
  await saving
  // What the commit saved is what was there when it began, not what changed since.
  await volume.expectSaved()
  await expectSound(volume)
  expect(await changesInPlace(volume)).toBe(false)
  expect(await changesInPlace(volume)).toBe(true)
  await volume.sync()
  await volume.expectSaved()
  await expectSound(volume)
  await volume.close()
})

test("a revision pinned during a commit reads the pages that commit is writing", async () => {
  const volume = await volumeWith(F, page())
  const root = volume.holdRoot()
  const saving = volume.sync()
  await root.entered.promise
  await volume.pin(F)
  expect(await changesInPlace(volume)).toBe(false)
  expect(await changesInPlace(volume)).toBe(true)
  root.release.resolve()
  await saving
  // The commit's pages are saved now. Those made since still wait, and no revision reads them.
  expect(await changesInPlace(volume)).toBe(true)
  await expectSound(volume)
  await volume.sync()
  await volume.driver.collectGarbage()
  await expectSound(volume)
  await volume.close()
})

test("a commit whose root never lands leaves every revision readable", async () => {
  const volume = await volumeWith(F, page())
  await volume.sync()
  await volume.write(F, page())
  await volume.pin(F)
  const root = volume.holdRoot()
  const saving = accepted(volume.sync())
  await root.entered.promise
  expect(await changesInPlace(volume)).toBe(false)
  await volume.pin(F)
  await changesInPlace(volume)
  expect(await changesInPlace(volume)).toBe(true)

  root.release.reject(new VfsErrnoError(Errno.EIO, "the root was lost"))
  await expect(saving).rejects.toMatchObject({ errno: Errno.EIO })
  await expect(volume.sync()).rejects.toMatchObject({ errno: Errno.EIO })
  await volume.expectAllPinned()
  await volume.expectSaved()
  for (const pin of volume.pins.slice()) volume.release(pin)
  await volume.driver.release().catch(() => undefined)
})

test("a commit refused for lack of room keeps its pages, and the next one saves them all", async () => {
  const volume = await volumeWith(F, page())
  await volume.sync()
  await volume.write(F, page())
  await volume.pin(F)
  await volume.write(F, page())

  await refuseSave(volume)
  await expectSound(volume)
  await volume.expectSaved()

  // Half of the pages may have reached the disk. A change in place is written again with the rest.
  const { mapRoot } = volume
  await volume.truncate(F, BLOCK_SIZE / 2)
  expect(volume.mapRoot).toBe(mapRoot)
  await volume.pin(F)
  await volume.truncate(F, BLOCK_SIZE / 4)
  expect(volume.mapRoot).not.toBe(mapRoot)
  await expectSound(volume)

  await volume.sync()
  await volume.expectSaved()
  await expectSound(volume)
  await volume.close()
})

test("a change that fails puts back every page it changed in place", async () => {
  const volume = await volumeWith(F, freshBytes(3 * BLOCK_SIZE))
  await volume.sync()
  await volume.pin(F)
  // Waiting pages, some of which the second revision reads and some of which are newer.
  await volume.write(F, page(), BLOCK_SIZE)
  await volume.pin(F)
  await volume.write(F, page(), BLOCK_SIZE)
  const { mapRoot } = volume
  const waiting = new Map(volume.state.pendingBlocks)

  // The write begins and ends inside saved blocks. Its second read comes after its first changes.
  volume.disk.failReadIn = 2
  const across = freshBytes(2 * BLOCK_SIZE)
  await expect(volume.write(F, across, BLOCK_SIZE / 2)).rejects.toThrow(BAD_READ)
  expect(volume.mapRoot).toBe(mapRoot)
  expect(new Map(volume.state.pendingBlocks)).toEqual(waiting)
  await expectSound(volume)

  await volume.write(F, across, BLOCK_SIZE / 2)
  expect(volume.mapRoot).toBe(mapRoot)
  await volume.sync()
  await volume.expectSaved()
  await expectSound(volume)
  await volume.close()
})

test("a stage that spills, is published or is dropped leaves revisions alone", async () => {
  const volume = await volumeWith(F, page())
  await volume.pin(F)
  const kept = await volume.openStage()
  const dropped = await volume.openStage()
  const spilling = freshBytes((STAGE_FLUSH_THRESHOLD_BLOCKS + 3) * BLOCK_SIZE)
  await volume.appendStage(kept, spilling)
  await volume.write(F, page())
  await volume.pin(F)
  await volume.appendStage(dropped, spilling)
  await volume.write(F, page())
  await expectSound(volume)

  await volume.publishStage(kept, F)
  await volume.pin(F)
  await volume.driver.abortFileStage(dropped.handle)
  await volume.write(F, page())
  await volume.write(F, page(), BLOCK_SIZE)
  await expectSound(volume)

  await volume.sync()
  await volume.driver.collectGarbage()
  await volume.expectSaved()
  await expectSound(volume)
  await volume.close()
})

test("an unlinked file reads the same while it is open, and its revision after that", async () => {
  const volume = await volumeWith(F, page())
  await volume.pin(F)
  await volume.write(F, page())
  const pin = await volume.pin(F)
  const unlinked = await volume.unlinkOpen(F)
  await volume.create("g")
  await volume.write("g", page())
  await volume.write("g", page())
  await expectInode(volume.driver, unlinked.file)
  await expectSound(volume)

  unlinked.close()
  await volume.write("g", page())
  await volume.sync()
  await volume.driver.collectGarbage()
  await expectSound(volume)
  volume.release(pin)
  await volume.write("g", page())
  await volume.driver.collectGarbage()
  await expectSound(volume)
  await volume.expectSaved()
  await volume.close()
})

/** What the newest revision reads, beside one that reads waiting pages. */
const newestReads = { "that revision": F, "a revision without blocks": SMALL }

test.each(Object.entries(newestReads))(
  "a collection keeps saved blocks that only a revision's waiting page names, when the newest is %s",
  async (_name, last) => {
    const volume = await volumeWith(F, freshBytes(8 * BLOCK_SIZE))
    await volume.create(SMALL)
    await volume.sync()
    // The revision reads a page that waits. That page names blocks which are saved.
    await volume.write(F, page())
    await volume.pin(F)
    if (last !== F) await volume.pin(last)
    await volume.write(F, freshBytes(8 * BLOCK_SIZE))
    await volume.sync()
    // Neither saved root names the first blocks after this.
    await volume.driver.rotateFallbackSlot()
    const { blocksReclaimed } = await volume.driver.collectGarbage()
    expect(blocksReclaimed).toBeGreaterThan(0n)

    // Whatever the collection freed holds other bytes now.
    await volume.create("g")
    await volume.write("g", freshBytes(64 * BLOCK_SIZE))
    await volume.sync()
    await volume.expectAllPinned()
    await expectSound(volume)
    await volume.close()
  },
)

/** How many blocks each of `changes` changes of a file's mode adds to those that wait. */
async function newPagesPerChange(volume: ModelVolume, changes: number): Promise<number[]> {
  const added: number[] = []
  for (let change = 0; change < changes; change++) {
    const before = volume.driver.currentAllocatedBlocks
    const waiting = volume.state.pendingBlocks.unfrozenCount
    await volume.chmod(F, 0o600 + (change % 8))
    added.push(Number(volume.driver.currentAllocatedBlocks - before))
    expect(volume.state.pendingBlocks.unfrozenCount - waiting).toBe(added.at(-1)!)
  }
  return added
}

test("a pinned file costs its pages once per revision, not once per change", async () => {
  const volume = await volumeWith(F, page())
  await volume.sync()
  await volume.pin(F)
  expect(await newPagesPerChange(volume, 5)).toEqual([1, 0, 0, 0, 0])
  await volume.pin(F)
  expect(await newPagesPerChange(volume, 5)).toEqual([1, 0, 0, 0, 0])
  volume.release(volume.pins[0]!)
  expect(await newPagesPerChange(volume, 5)).toEqual([0, 0, 0, 0, 0])
  await volume.sync()
  expect(await newPagesPerChange(volume, 5)).toEqual([1, 0, 0, 0, 0])
  volume.expectWaitingCounted()
  await volume.close()
})

/** Blocks a copy of many small files adds, and how many of them wait to be saved. */
async function copyFiles(pinned: boolean): Promise<{ added: bigint; waiting: number }> {
  const volume = await volumeWith("program", page())
  await volume.sync()
  if (pinned) await volume.pin("program")
  const before = volume.driver.currentAllocatedBlocks
  for (let file = 0; file < COPIED; file++) {
    const name = `file-${file}`
    await volume.create(name)
    await volume.write(name, freshBytes(COPIED_BYTES))
    await volume.chmod(name, 0o600)
  }
  volume.expectWaitingCounted()
  const added = volume.driver.currentAllocatedBlocks - before
  const waiting = volume.state.pendingBlocks.unfrozenCount
  await expectSound(volume)
  await volume.sync()
  await volume.expectSaved()
  await volume.close()
  return { added, waiting }
}

test("copying many files makes as many pages with a pinned program as without", async () => {
  const pinned = await copyFiles(true)
  expect(pinned).toEqual(await copyFiles(false))
  const data = (COPIED * COPIED_BYTES) / BLOCK_SIZE
  // A new page per change would be thousands.
  expect(pinned.waiting - data).toBeLessThan(COPIED / 2)
})
