import { afterEach, beforeEach, expect, spyOn, test } from "bun:test"
import { RefusedGrowth } from "../vfs/diskfs/commit/full-volume.js"
import type { ExtentDisk } from "../vfs/diskfs/disk.js"
import { RESERVE_BYTES } from "../vfs/diskfs/commit/space-reserve.js"
import { DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import { Errno, TmpfsDriver, VfsEngine, VfsErrnoError } from "../vfs/index.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import type { VfsRootedFilesystem } from "../vfs/rooted.js"
import { accepted, SiteDisk } from "./fixtures/site-disk.ts"

/**
 * A volume at its own size limit refuses writes that add data, and collects for them only while that
 * can make room. Deletes, overwrites and changes of a file's attributes go on working.
 */

const LARGE = 8_000
/** Too large for the room that the tests leave, whatever is collected. */
const TOO_LARGE = 1_000
const ROOM = 400
/** Saves between refused writes. */
const STEPS = 200
const HOUR_MS = 3_600_000

/** The time that the volume sees. It stands still, so that only freed room allows a collection. */
let nowMs = 0
let clock: ReturnType<typeof spyOn>
beforeEach(() => {
  nowMs = 1_000
  clock = spyOn(performance, "now").mockImplementation(() => nowMs)
})
afterEach(() => {
  clock.mockRestore()
})

class CountingDisk extends FaultingMemoryDisk {
  afterPublish: (() => Promise<void>) | undefined

  override async publishRoot(
    ...args: Parameters<FaultingMemoryDisk["publishRoot"]>
  ): Promise<void> {
    await super.publishRoot(...args)
    await this.afterPublish?.()
  }
}

async function open(disk: ExtentDisk, maxBlocks?: bigint) {
  // Without idle collections: each one in these tests belongs to an operation.
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: true,
    maxBlocks,
    autoGc: { idleMs: HOUR_MS },
  })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  const close = async () => {
    await root.close()
    await driver.release()
  }
  return { driver, root, close }
}

async function write(root: VfsRootedFilesystem, name: string, blocks: number): Promise<void> {
  const file = await root.open(name, { access: "readwrite", create: true })
  try {
    await file.write(new Uint8Array(blocks * BLOCK_SIZE).fill(7), { offset: 0n })
  } finally {
    await file.close()
  }
}

/** Leave a known number of blocks beyond the saved data, including tree pages. */
async function openRefusing(
  prepare: (root: VfsRootedFilesystem) => Promise<void> = async () => {},
) {
  const disk = new CountingDisk()
  const first = await open(disk)
  await write(first.root, "large", LARGE)
  await write(first.root, "target", 1)
  await prepare(first.root)
  await first.root.sync()
  await first.driver.collectGarbage()
  const size = first.driver.currentAllocatedBlocks - first.driver.freeBlockCount
  await first.root.close()
  first.driver.relinquish()

  const volume = await open(disk, size + BigInt(ROOM))
  const target = await volume.root.open("target", { access: "readwrite" })
  const grow = (blocks: number) =>
    accepted(target.write(new Uint8Array(blocks * BLOCK_SIZE).fill(8), { offset: 0n }))
  const change = async (step: number) => {
    await volume.root.chmod("large", step % 2 === 0 ? 0o600 : 0o644)
    await volume.root.sync()
  }
  const close = async () => {
    await target.close()
    await volume.close()
  }
  return { ...volume, disk, grow, change, close }
}

/** Run `step` many times, and answer how many roots each published on average. */
async function rootsPerStep(disk: CountingDisk, step: (index: number) => Promise<void>) {
  const before = disk.publishCount
  for (let index = 0; index < STEPS; index++) await step(index)
  return (disk.publishCount - before) / STEPS
}

test("repeated oversized overwrites share one collection even on a clean volume", async () => {
  const { root, disk, close } = await openRefusing()
  const before = disk.publishCount
  for (let i = 0; i < 8; i++) {
    expect(await accepted(write(root, "large", TOO_LARGE))).toBe(false)
  }
  expect(disk.publishCount - before).toBe(2)
  await close()
})

test.each([{ durable: true }, { durable: false }])(
  "sealed tree growth leaves room to delete, durable $durable",
  async ({ durable }) => {
    const { driver, disk, root, close } = await openRefusing()
    const source = new TmpfsDriver()
    const engine = new VfsEngine()
    await engine.mount({ at: "/", driver: source })
    const tree = await engine.openRoot("/")
    const blocks = 260
    const maxBytes = blocks * BLOCK_SIZE
    await write(tree, "contents", blocks)
    // The same payload cannot be written normally, though it would fit without the holdback.
    expect(await accepted(write(root, "target", blocks))).toBe(false)
    const name = new TextEncoder().encode("tree")
    const publish = () =>
      driver.publishSealedTree(driver.rootInode, name, source, { exclusive: true, durable })
    const before = disk.publishCount
    for (let i = 0; i < 4; i++) expect(await accepted(publish())).toBe(false)
    expect(disk.publishCount).toBe(before)
    await root.unlink("large")
    await root.sync()
    // Retire the fallback superblock that still names the old tree.
    await driver.rotateFallbackSlot()
    await driver.collectGarbage()
    await publish()
    await root.sync()
    expect((await root.readFile("tree/contents", { maxBytes })).bytes).toEqual(
      new Uint8Array(maxBytes).fill(7),
    )
    await tree.close()
    await close()
  },
)

test("an allocated page of a sparse file can be overwritten when filling a hole cannot", async () => {
  const { root, close } = await openRefusing(async (root) => {
    const file = await root.open("target", { access: "readwrite" })
    await file.truncate(BigInt(4 * BLOCK_SIZE))
    await file.close()
  })
  const filler = await root.open("large", { access: "readwrite" })
  const page = new Uint8Array(BLOCK_SIZE).fill(9)
  let offset = BigInt(LARGE * BLOCK_SIZE)
  while (await accepted(filler.write(page, { offset }))) {
    offset += BigInt(BLOCK_SIZE)
    await root.sync()
  }
  await filler.close()
  const file = await root.open("target", { access: "readwrite" })
  expect(await accepted(file.write(page, { offset: BigInt(BLOCK_SIZE) }))).toBe(false)
  await file.write(page, { offset: 0n })
  await root.sync()
  const data = (await root.readFile("target")).bytes
  expect(data[0]).toBe(9)
  expect(data[BLOCK_SIZE]).toBe(0)
  await file.close()
  await close()
})

test("a program that ignores refusals has no collection for each write", async () => {
  const { disk, grow, change, close } = await openRefusing()
  expect(await grow(TOO_LARGE)).toBe(false)
  const roots = await rootsPerStep(disk, async (index) => {
    await change(index)
    expect(await grow(TOO_LARGE)).toBe(false)
  })
  // Each step saves once, and a collection publishes two more.
  expect(roots).toBeLessThan(1.5)
  await close()
})

test("a volume refusal leaves the site reserve available for a later quota failure", async () => {
  const disk = new SiteDisk(true)
  const { root, close } = await open(disk, 1_600n)
  await write(root, "saved", 800)
  await write(root, "target", 1)
  await root.sync()
  const reserve = RESERVE_BYTES / BLOCK_SIZE
  expect(disk.reserved).toBe(reserve)
  expect(await accepted(write(root, "target", TOO_LARGE))).toBe(false)
  expect(disk.reserved).toBe(reserve)
  expect((await root.readFile("target")).bytes).toEqual(new Uint8Array(BLOCK_SIZE).fill(7))

  disk.blocks = disk.used
  await write(root, "target", 100)
  expect(await accepted(root.sync())).toBe(false)
  expect(disk.reserved).toBe(reserve)
  await root.unlink("saved")
  await root.sync()
  expect((await root.readFile("target")).bytes).toEqual(new Uint8Array(100 * BLOCK_SIZE).fill(7))
  await close()
})

test("an oversized overwrite leaves unrelated writes unsaved and intact", async () => {
  const { root, disk, close } = await openRefusing()
  await write(root, "waiting", 1)
  const before = disk.publishCount
  expect(await accepted(write(root, "large", TOO_LARGE))).toBe(false)
  expect(disk.publishCount).toBe(before)
  expect((await root.readFile("waiting")).bytes).toEqual(new Uint8Array(BLOCK_SIZE).fill(7))
  await close()
})

test("a revision dropped while the collector publishes frees the next write", async () => {
  const { root, disk, grow, close } = await openRefusing()
  const revision = await root.openRevision("target")
  await root.unlink("large")
  await root.sync()
  const afterTrace = disk.publishCount + 2
  disk.afterPublish = async () => {
    if (disk.publishCount === afterTrace) await revision.close()
  }
  expect(await grow(TOO_LARGE)).toBe(false)
  disk.afterPublish = undefined
  expect(await grow(TOO_LARGE)).toBe(true)
  await close()
})

test("unlinking hard links frees metadata without deleting the inode", async () => {
  const links = Array.from({ length: 1_200 }, (_, index) => String(index).padStart(240, "x"))
  const { root, grow, close } = await openRefusing(async (root) => {
    for (const link of links) await root.link("large", link)
  })
  expect(await grow(ROOM)).toBe(false)
  for (const link of links) await root.unlink(link)
  await root.sync()
  expect(await grow(ROOM)).toBe(true)
  await close()
})

/** Every way to free the data of `large`. Each returns once that is done and saved. */
const FREEING: Record<
  string,
  (root: VfsRootedFilesystem, refused: () => Promise<void>) => Promise<void>
> = {
  "a file was deleted": async (root, refused) => {
    await refused()
    await root.unlink("large")
  },
  "a file was cut": async (root, refused) => {
    await refused()
    const file = await root.open("large", { access: "readwrite" })
    await file.truncate(BigInt(BLOCK_SIZE))
    await file.close()
  },
  "a file was replaced by another": async (root, refused) => {
    await refused()
    await root.rename("other", "large")
  },
  "a deleted file was closed": async (root, refused) => {
    const file = await root.open("large", { access: "read" })
    await root.unlink("large")
    await root.sync()
    await refused()
    await file.close()
  },
  "a snapshot that held deleted data was closed": async (root, refused) => {
    const revision = await root.openRevision("large")
    await root.unlink("large")
    await root.sync()
    await refused()
    await revision.close()
  },
  "a snapshot of another file was closed": async (root, refused) => {
    const revision = await root.openRevision("other")
    await root.unlink("large")
    await root.sync()
    await refused()
    await revision.close()
  },
}

test.each(Object.keys(FREEING))("a write fits as soon as %s", async (how) => {
  const { root, grow, close } = await openRefusing((root) => write(root, "other", 1))
  await FREEING[how]!(root, async () => expect(await grow(TOO_LARGE)).toBe(false))
  await root.sync()
  expect(await grow(TOO_LARGE)).toBe(true)
  await close()
})

test("deleting enough files without data makes room too, also without a save between", async () => {
  const FILES = 8_000
  const { root, grow, close, disk } = await openRefusing(async (root) => {
    for (let index = 0; index < FILES; index++) await write(root, `empty${index}`, 0)
  })
  expect(await grow(ROOM)).toBe(false)
  const before = disk.publishCount
  for (let index = 0; index < FILES; index++) await root.unlink(`empty${index}`)
  expect(disk.publishCount).toBe(before)
  await root.sync()
  expect(await grow(ROOM)).toBe(true)
  await close()
})

test("a smaller growth can collect the garbage that keeps it from fitting", async () => {
  const { grow, change, close, disk, root } = await openRefusing()
  expect(await grow(TOO_LARGE)).toBe(false)
  for (let step = 0; step < 20; step++) await change(step)
  const before = disk.publishCount
  const blocks = 190
  expect(await grow(blocks)).toBe(true)
  expect(disk.publishCount - before).toBe(2)
  expect((await root.readFile("target")).bytes.byteLength).toBe(blocks * BLOCK_SIZE)
  await close()
})

test("a full volume takes overwrites and new attributes, and collects for few of them", async () => {
  const { root, disk, close } = await openRefusing()
  let files = 0
  while (await accepted(write(root, `more${files}`, 1))) {
    files++
    await root.sync()
  }
  expect(files).toBeGreaterThan(10)
  const file = await root.open("large", { access: "readwrite" })
  const roots = await rootsPerStep(disk, async (index) => {
    await file.write(new Uint8Array(BLOCK_SIZE).fill(index), { offset: BigInt(index * BLOCK_SIZE) })
    await root.sync()
    await root.chmod("large", index % 2 === 0 ? 0o600 : 0o644)
    await root.sync()
    expect(await accepted(write(root, "new", ROOM))).toBe(false)
  })
  expect(roots).toBeLessThan(3)
  const first = new Uint8Array(1)
  await file.read(first, { offset: BigInt(9 * BLOCK_SIZE) })
  expect(first[0]).toBe(9)
  await file.close()
  await close()
})

test("a file can always be deleted after a refusal", async () => {
  const { root, grow, change, close } = await openRefusing()
  for (let step = 0; step < STEPS; step++) {
    await change(step)
    expect(await grow(TOO_LARGE)).toBe(false)
  }
  await root.unlink("large")
  await root.sync()
  expect(await grow(TOO_LARGE)).toBe(true)
  await close()
})

test.each(["reserve", "publish"])(
  "a delete never saves unrelated writes before a fatal %s failure",
  async (fault) => {
    const initial = new FaultingMemoryDisk()
    const saved = await open(initial)
    await write(saved.root, "saved", 1)
    for (let i = 0; i < 500; i++) await write(saved.root, "empty" + i, 0)
    await saved.root.sync()
    await saved.driver.collectGarbage()
    const used = saved.driver.currentAllocatedBlocks - saved.driver.freeBlockCount
    await saved.close()
    const disk = Object.assign(initial.cloneAfterCrash(), {
      faulted: false,
      async holdReserve(): Promise<number> {
        if (fault === "publish") return RESERVE_BYTES
        this.faulted = true
        throw new VfsErrnoError(Errno.EIO, "reserve failed")
      },
    })
    const { root, driver } = await open(disk, used + 60n)
    let rollbacks = 0
    driver.onRollback(() => {
      rollbacks++
    })
    await root.rename("saved", "waiting")
    if (fault === "publish") disk.faults.failMetaFlush = true
    for (let i = 0; i < 500; i++) {
      if (!(await accepted(root.unlink("empty" + i)))) break
    }
    expect(rollbacks).toBe(0)
    expect((await root.readFile("waiting")).bytes[0]).toBe(7)
    await expect(root.sync()).rejects.toMatchObject({ errno: Errno.EIO })
    expect(rollbacks).toBe(1)
    expect((await root.readFile("saved")).bytes[0]).toBe(7)
    await root.close()
    await driver.release()
  },
)

test("without anything freed, collections for refused writes take a small part of the time", () => {
  const collectMs = 100
  const refused = new RefusedGrowth(BLOCK_SIZE, collectMs, false)
  nowMs += 19 * collectMs
  expect(refused.mayFit(BLOCK_SIZE, 0)).toBe(false)
  nowMs += 2 * collectMs
  expect(refused.mayFit(BLOCK_SIZE, 0)).toBe(true)
})
