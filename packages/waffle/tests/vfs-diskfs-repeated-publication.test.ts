import { expect, setDefaultTimeout, test } from "bun:test"
import { createTestFilesystem } from "../testing/filesystem.js"
import type { CowBTree } from "../vfs/diskfs/btree.js"
import type { ExtentDisk, ExtentWriteBatchItem } from "../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../vfs/diskfs/index.js"
import type { DiskfsRoots } from "../vfs/diskfs/root-record.js"
import { VfsEngine } from "../vfs/engine.js"
import { Errno, type ErrnoCode } from "../vfs/errno.js"
import { PublicRootedHandle } from "../vfs/public/handles.js"
import {
  Durability,
  type EntryCondition,
  type FileStage,
  type Publication,
  type RootedFilesystem,
} from "../vfs/public/types.js"
import { BLOCK_SIZE } from "../vfs/types.js"
import { drain, enc, observe, PublicationDisk } from "./fixtures/diskfs-publication.js"
import { noRoom } from "./fixtures/site-disk.ts"
import { SUBPROCESS_TEST_MS } from "./subprocess-caps.ts"

setDefaultTimeout(SUBPROCESS_TEST_MS)

const operation = "op-once"
const BODY = enc.encode("the same bytes")
/** Complete bytes this long go through a stage of their own. */
const STAGED_BODY = new Uint8Array(65 * BLOCK_SIZE).fill(0x5a)
const NO_FINGERPRINT = new Uint8Array(0)

type Ask = (root: RootedFilesystem, durability: Durability) => Promise<Publication>

async function finishedStage(root: RootedFilesystem, body: Uint8Array): Promise<FileStage> {
  const stage = await root.stageFile()
  await stage.write(body)
  await stage.finish()
  return stage
}

async function sealedStage(root: RootedFilesystem, body: Uint8Array): Promise<FileStage> {
  const stage = await finishedStage(root, body)
  await stage.seal()
  return stage
}

const STAGE = { finished: finishedStage, sealed: sealedStage }

/** Whether the file takes new content. A sealed one refuses it. */
async function isWritable(root: RootedFilesystem, path: string): Promise<boolean> {
  try {
    await root.replaceContent(path, enc.encode("written"), {
      operation: `write-${path}`,
      durability: Durability.VISIBLE,
    })
    return true
  } catch (error) {
    expect(error).toMatchObject({ errno: Errno.EPERM })
    return false
  }
}

/** Publish from a fresh stage. A refused one is still the caller's to discard. */
async function fromStage(
  root: RootedFilesystem,
  publish: (stage: FileStage) => Promise<Publication>,
): Promise<Publication> {
  const stage = await finishedStage(root, BODY)
  try {
    return await publish(stage)
  } catch (error) {
    await stage.abort()
    throw error
  }
}

const REPLACE_FILE: Record<string, Ask> = {
  "replaceFile from bytes": (root, durability) =>
    root.replaceFile("a", BODY, { operation, durability }),
  "replaceFile from staged bytes": (root, durability) =>
    root.replaceFile("a", STAGED_BODY, { operation, durability }),
  "replaceFile from a stage": (root, durability) =>
    fromStage(root, (stage) => root.replaceFile("a", stage, { operation, durability })),
}

const EVERY_KIND: Record<string, Ask> = {
  ...REPLACE_FILE,
  "replaceContent from bytes": (root, durability) =>
    root.replaceContent("b", BODY, { operation, durability }),
  "replaceContent from a stage": (root, durability) =>
    fromStage(root, (stage) => root.replaceContent("b", stage, { operation, durability })),
  replaceSymlink: (root, durability) => root.replaceSymlink("c", "b", { operation, durability }),
}

/** A disk that can hold a root before it is saved, and can run out of room. */
class RepeatDisk extends PublicationDisk {
  full = false

  override async writeBatch(items: readonly ExtentWriteBatchItem[]): Promise<void> {
    if (this.full) throw noRoom()
    await super.writeBatch(items)
  }
}

async function openVolume(disk: ExtentDisk) {
  const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, autoGc: false })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = new PublicRootedHandle(
    Symbol("repeat"),
    engine,
    await engine.openRoot("/"),
    driver,
    new Map(),
  )
  const close = async () => {
    await root.close()
    await driver.release()
  }
  return { driver, root, close }
}

/** A volume that holds the saved file `b`. */
async function openWithFile() {
  const disk = new RepeatDisk()
  const volume = await openVolume(disk)
  await volume.root.replaceFile("b", BODY, {
    operation: "earlier",
    durability: Durability.VISIBLE,
  })
  await volume.root.sync()
  return { disk, ...volume }
}

/** Whether a crash now would leave the operation saved. */
async function survivesCrash(disk: RepeatDisk): Promise<boolean> {
  const { driver, close } = await openVolume(disk.cloneAfterCrash())
  try {
    return (await driver.reconcile(operation, NO_FINGERPRINT)) !== undefined
  } finally {
    await close()
  }
}

async function stageRecords(driver: DiskfsDriver): Promise<number> {
  const { btree, roots } = driver as unknown as {
    readonly btree: CowBTree
    readonly roots: DiskfsRoots
  }
  return (await btree.scanAll(roots.stages)).length
}

async function expectRefused(work: Promise<unknown>, errno: ErrnoCode): Promise<void> {
  await expect(work).rejects.toMatchObject({ errno })
}

for (const [name, ask] of Object.entries(EVERY_KIND)) {
  test.each([
    [Durability.VISIBLE, true],
    [Durability.VISIBLE, false],
    [Durability.DURABLE, true],
    [Durability.DURABLE, false],
  ] as const)(`${name}, asked again as %s, first one saved: %p`, async (again, isSaved) => {
    const fs = await createTestFilesystem({ storage: "disk" })
    const root = await fs.root("/")
    await root.replaceFile("b", BODY, { operation: "earlier", durability: Durability.VISIBLE })
    await fs.sync()
    const first = await ask(root, Durability.VISIBLE)
    if (isSaved) await fs.sync()
    const second = await ask(root, again)
    expect(second.durability).toBe(again)
    expect(second.mutation).toBe(first.mutation)
    expect(second.version).toEqual(first.version)
    await fs.dispose()
  })

  test(`${name}, asked again as durable, answers once the first change survives a crash`, async () => {
    const { disk, driver, root, close } = await openWithFile()
    try {
      const first = await ask(root, Durability.VISIBLE)
      const held = disk.holdRoot()
      const repeat = observe(ask(root, Durability.DURABLE))
      await Promise.race([held.entered.promise, repeat.work])
      await drain()
      expect(repeat.done()).toBe(false)
      expect(await survivesCrash(disk)).toBe(false)

      held.release.resolve()
      const second = await repeat.work
      expect(await survivesCrash(disk)).toBe(true)
      expect(second.mutation).toBe(first.mutation)
      expect(second.version).toEqual(first.version)
      expect(await stageRecords(driver)).toBe(0)
    } finally {
      disk.resume()
      await close()
    }
  })

  test(`${name}, asked again as durable while the first change is being saved, waits for it`, async () => {
    const { disk, root, close } = await openWithFile()
    try {
      const first = await ask(root, Durability.VISIBLE)
      const held = disk.holdRoot()
      const sync = root.sync()
      await held.entered.promise
      const repeat = observe(ask(root, Durability.DURABLE))
      await drain()
      expect(repeat.done()).toBe(false)
      expect(await survivesCrash(disk)).toBe(false)

      held.release.resolve()
      await sync
      expect((await repeat.work).mutation).toBe(first.mutation)
      expect(await survivesCrash(disk)).toBe(true)
    } finally {
      disk.resume()
      await close()
    }
  })
}

for (const isSaved of [true, false]) {
  const when = isSaved ? "saved" : "unsaved"

  test(`an ${when} operation refuses other arguments, content or destination`, async () => {
    const { driver, root, close } = await openWithFile()
    const same = { operation, durability: Durability.VISIBLE } as const
    const first = await root.replaceFile("a", BODY, same)
    if (isSaved) await root.sync()

    const others: (() => Promise<unknown>)[] = [
      () => root.replaceFile("a", enc.encode("other bytes"), same),
      () => root.replaceFile("other", BODY, same),
      () => root.replaceFile("a", BODY, { ...same, mode: 0o600 }),
      () => root.replaceFile("a", BODY, { ...same, ifSize: BigInt(BODY.byteLength) }),
      () => root.replaceFile("a", BODY, { ...same, ifVersion: first.version }),
      () => root.replaceFile("a", BODY, { ...same, durability: Durability.DURABLE, mode: 0o600 }),
      () => root.replaceContent("a", BODY, same),
      () => root.replaceSymlink("a", "b", same),
    ]
    for (const other of others) await expectRefused(other(), Errno.EINVAL)

    const stage = await finishedStage(root, enc.encode("other bytes"))
    await expectRefused(root.replaceFile("a", stage, same), Errno.EINVAL)
    await stage.abort()

    expect((await root.readFile("a")).bytes).toEqual(BODY)
    await expectRefused(root.stat("other"), Errno.ENOENT)
    expect((await root.replaceFile("a", BODY, same)).version).toEqual(first.version)
    expect(await stageRecords(driver)).toBe(0)
    await close()
  })

  test.each([
    ["finished", "sealed"],
    ["sealed", "finished"],
  ] as const)(
    `an ${when} operation from a %s stage refuses a %s one, which stays usable`,
    async (first, second) => {
      const { driver, root, close } = await openWithFile()
      const same = { operation, durability: Durability.VISIBLE } as const
      const published = await root.replaceFile("a", await STAGE[first](root, BODY), same)
      if (isSaved) await root.sync()

      const other = await STAGE[second](root, BODY)
      for (const durability of [Durability.VISIBLE, Durability.DURABLE]) {
        await expectRefused(root.replaceFile("a", other, { operation, durability }), Errno.EINVAL)
      }
      expect((await root.stat("a")).version).toEqual(published.version)
      const repeated = await root.replaceFile("a", await STAGE[first](root, BODY), same)
      expect(repeated).toEqual(published)

      await root.replaceFile("other", other, { ...same, operation: "op-other" })
      expect(await isWritable(root, "a")).toBe(first === "finished")
      expect(await isWritable(root, "other")).toBe(second === "finished")
      expect(await stageRecords(driver)).toBe(0)
      await close()
    },
  )

  test(`an ${when} operation refuses a size that matches only in its low 64 bits`, async () => {
    const { root, close } = await openWithFile()
    const size = BigInt(BODY.byteLength)
    const visible = { durability: Durability.VISIBLE } as const
    const asks = [
      (ifSize: bigint) =>
        root.replaceFile("b", BODY, { ...visible, operation: "once-file", ifSize }),
      (ifSize: bigint) =>
        root.replaceContent("b", BODY, { ...visible, operation: "once-content", ifSize }),
    ]
    for (const ask of asks) {
      const first = await ask(size)
      if (isSaved) await root.sync()
      await expectRefused(ask(size + (1n << 64n)), Errno.EINVAL)
      expect(await ask(size)).toEqual(first)
    }
    await close()
  })

  test(`an ${when} conditional request repeats although its condition no longer holds`, async () => {
    const { root, close } = await openWithFile()
    const conditions: [string, EntryCondition][] = [
      ["b", { ifVersion: (await root.stat("b")).version }],
      ["new", { exclusive: true }],
    ]
    for (const [path, condition] of conditions) {
      const ask = () =>
        root.replaceFile(path, enc.encode("next"), {
          ...condition,
          operation: `once-${path}`,
          durability: Durability.VISIBLE,
        })
      const first = await ask()
      if (isSaved) await root.sync()
      expect(await ask()).toEqual(first)
    }
    await close()
  })

  test(`an ${when} operation answers a repeat after its file changed, and leaves the file alone`, async () => {
    const { root, close } = await openWithFile()
    const ask = REPLACE_FILE["replaceFile from bytes"]!
    const first = await ask(root, Durability.VISIBLE)
    if (isSaved) await root.sync()
    await root.replaceFile("a", enc.encode("later"), {
      operation: "later",
      durability: Durability.VISIBLE,
    })
    expect(await ask(root, Durability.VISIBLE)).toEqual(first)
    expect((await root.readFile("a")).bytes).toEqual(enc.encode("later"))
    await close()
  })

  test(`a repeat of an ${when} operation uses up its stage`, async () => {
    const { driver, root, close } = await openWithFile()
    const ask = REPLACE_FILE["replaceFile from a stage"]!
    await ask(root, Durability.VISIBLE)
    if (isSaved) await root.sync()
    const stage = await finishedStage(root, BODY)
    expect(await stageRecords(driver)).toBe(1)
    await root.replaceFile("a", stage, { operation, durability: Durability.VISIBLE })
    expect(await stageRecords(driver)).toBe(0)
    await expect(
      root.replaceFile("again", stage, { operation: "again", durability: Durability.VISIBLE }),
    ).rejects.toThrow()
    await expectRefused(root.stat("again"), Errno.ENOENT)
    await close()
  })
}

test("a first request that was undone leaves nothing to answer a repeat with", async () => {
  const { disk, driver, root, close } = await openWithFile()
  disk.full = true
  await expectRefused(
    root.replaceFile("a", BODY, { operation, durability: Durability.DURABLE }),
    Errno.ENOSPC,
  )
  await expectRefused(root.stat("a"), Errno.ENOENT)

  disk.full = false
  // A receipt left behind would refuse these other bytes.
  const other = enc.encode("other bytes")
  await root.replaceFile("a", other, { operation, durability: Durability.DURABLE })
  expect((await root.readFile("a")).bytes).toEqual(other)
  expect(await survivesCrash(disk)).toBe(true)
  expect(await stageRecords(driver)).toBe(0)
  await close()
})

test("a first request lost with its commit answers no repeat, before or after a new mount", async () => {
  const { disk, root, close } = await openWithFile()
  const ask = REPLACE_FILE["replaceFile from bytes"]!
  await ask(root, Durability.VISIBLE)
  disk.faults.failMetaWrite = true
  await expect(root.sync()).rejects.toThrow()
  for (const durability of [Durability.VISIBLE, Durability.DURABLE]) {
    await expectRefused(ask(root, durability), Errno.EIO)
  }
  await close().catch(() => undefined)

  const again = await openVolume(disk.cloneAfterCrash())
  await expectRefused(again.root.stat("a"), Errno.ENOENT)
  const other = enc.encode("other bytes")
  await again.root.replaceFile("a", other, { operation, durability: Durability.DURABLE })
  expect((await again.root.readFile("a")).bytes).toEqual(other)
  await again.close()
})

test("a repeat on a full disk stays unsaved until there is room", async () => {
  const { disk, root, close } = await openWithFile()
  const ask = REPLACE_FILE["replaceFile from bytes"]!
  const first = await ask(root, Durability.VISIBLE)
  disk.full = true
  await expectRefused(root.sync(), Errno.ENOSPC)
  await expectRefused(ask(root, Durability.DURABLE), Errno.ENOSPC)
  expect(await survivesCrash(disk)).toBe(false)

  disk.full = false
  const second = await ask(root, Durability.DURABLE)
  expect(second.mutation).toBe(first.mutation)
  expect(second.version).toEqual(first.version)
  expect(await survivesCrash(disk)).toBe(true)
  await close()
})

test("a durable repeat that found no room can be tried again with its stage", async () => {
  const { disk, driver, root, close } = await openWithFile()
  const first = await REPLACE_FILE["replaceFile from a stage"]!(root, Durability.VISIBLE)
  const stage = await finishedStage(root, BODY)
  const repeat = () => root.replaceFile("a", stage, { operation, durability: Durability.DURABLE })
  disk.full = true
  await expectRefused(repeat(), Errno.ENOSPC)
  expect(await survivesCrash(disk)).toBe(false)
  disk.full = false
  expect((await repeat()).version).toEqual(first.version)
  expect(await survivesCrash(disk)).toBe(true)
  expect(await stageRecords(driver)).toBe(0)
  await close()
})
