import { describe, expect, test } from "bun:test"
import { BLOCK_SIZE, VfsEngine } from "../vfs/index.js"
import { BLOCKS_PER_EXTENT, DiskfsDriver, FaultingMemoryDisk } from "../vfs/diskfs/index.js"
import type { BlockAddress } from "../vfs/diskfs/format.js"
import { VfsOwnerLostError } from "../vfs/shared/owner-lost.js"

/** Blocks in the file that fills a data extent of its own. */
const DATA_BLOCKS = 512

/**
 * A memory disk whose storage can be lost the way an OPFS volume's is: the loss latches, the disk
 * reports itself faulted, and the call that met it rejects with the loss.
 */
class LosingDisk extends FaultingMemoryDisk {
  storageLoss: VfsOwnerLostError | undefined
  /** Hold the next root publication until `release`. */
  holdPublish = false
  /** Lose storage at the next extent reclaim. */
  loseOnReclaim = false
  /** Lose storage once this many more superblock slots have been read. */
  loseAfterMetaReads = 0
  private readonly held = Promise.withResolvers<void>()
  private readonly entered = Promise.withResolvers<void>()

  get faulted(): boolean {
    return this.storageLoss !== undefined
  }

  lose(): VfsOwnerLostError {
    this.storageLoss ??= new VfsOwnerLostError("Storage lost")
    return this.storageLoss
  }

  /** Resolves once a publication waits at the hold. */
  publishHeld(): Promise<void> {
    return this.entered.promise
  }

  release(): void {
    this.held.resolve()
  }

  override async publishRoot(
    expectedSequence: bigint,
    slot: 0 | 1,
    bytes: Uint8Array,
  ): Promise<void> {
    if (this.holdPublish) {
      this.holdPublish = false
      this.entered.resolve()
      await this.held.promise
    }
    if (this.storageLoss) throw this.storageLoss
    return super.publishRoot(expectedSequence, slot, bytes)
  }

  override async reclaimExtent(extent: number): Promise<void> {
    if (this.loseOnReclaim) throw this.lose()
    return super.reclaimExtent(extent)
  }

  override async readMeta(slot: 0 | 1, into: Uint8Array): Promise<void> {
    if (this.storageLoss) throw this.storageLoss
    await super.readMeta(slot, into)
    if (this.loseAfterMetaReads > 0 && --this.loseAfterMetaReads === 0) this.lose()
  }

  override async read(address: BlockAddress, into: Uint8Array): Promise<void> {
    if (this.storageLoss) throw this.storageLoss
    return super.read(address, into)
  }
}

async function mount(disk: LosingDisk) {
  const driver = await DiskfsDriver.open(disk, {
    formatIfEmpty: true,
    autoGc: false,
    maxBlocks: BigInt(BLOCKS_PER_EXTENT * 4),
  })
  const engine = new VfsEngine()
  await engine.mount({ at: "/", driver })
  const root = await engine.openRoot("/")
  return { driver, root }
}

type Root = Awaited<ReturnType<typeof mount>>["root"]

/** Lets every promise chain on the memory disk run to where it waits next. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

async function writeBytes(root: Root, name: string, bytes: Uint8Array, sync = false) {
  const fd = await root.open(name, { access: "write", create: true, truncate: true, sync })
  try {
    await fd.write(bytes)
  } finally {
    await fd.close()
  }
}

/** The error `promise` rejects with, or undefined once it resolves. */
async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
    return undefined
  } catch (error) {
    return error
  }
}

describe("diskfs storage loss", () => {
  test("an O_SYNC write waiting on a barrier whose storage is lost rejects with the loss", async () => {
    const disk = new LosingDisk()
    const { driver, root } = await mount(disk)
    const fd = await root.open("b.txt", { access: "write", create: true, sync: true })
    await writeBytes(root, "a.txt", new Uint8Array([1]))
    disk.holdPublish = true
    const barrier = driver.sync(0n)
    await disk.publishHeld()

    // The write lands in the next epoch and waits for that epoch's barrier, behind the held one.
    const applied = driver.currentMutationSeq()
    const written = rejection(fd.write(new Uint8Array([2])))
    await settle()
    expect(driver.currentMutationSeq()).toBe(applied + 1n)
    const loss = disk.lose()
    disk.release()

    expect(await rejection(barrier)).toBe(loss)
    expect(await written).toBe(loss)
    expect(await rejection(driver.sync(0n))).toBe(loss)
    await rejection(fd.close())
  })

  test("a whole-volume sync of a dirty epoch behind a lost barrier rejects with the loss", async () => {
    const disk = new LosingDisk()
    const { driver, root } = await mount(disk)
    await writeBytes(root, "a.txt", new Uint8Array([1]))
    disk.holdPublish = true
    const barrier = driver.sync(0n)
    await disk.publishHeld()

    await writeBytes(root, "b.txt", new Uint8Array([2]))
    const volume = driver.sync(0n)
    const loss = disk.lose()
    disk.release()

    expect(await rejection(barrier)).toBe(loss)
    expect(await rejection(volume)).toBe(loss)
  })

  test("storage lost while GC reclaims an extent fails every later sync of the clean volume", async () => {
    const disk = new LosingDisk()
    const { driver, root } = await mount(disk)
    await writeBytes(root, "large.bin", new Uint8Array(DATA_BLOCKS * BLOCK_SIZE).fill(1))
    await root.unlink("large.bin")
    await driver.sync(0n)
    await driver.rotateFallbackSlot()

    disk.loseOnReclaim = true
    const loss = await rejection(driver.collectGarbage({ reclaimEmptyExtents: true }))
    expect(loss).toBeInstanceOf(VfsOwnerLostError)
    expect(await rejection(driver.sync(0n))).toBe(loss)
    expect(await rejection(driver.sync(BigInt(Number.MAX_SAFE_INTEGER)))).toBe(loss)
  })

  test("storage lost while GC traces the fallback slot rejects the collection with the loss", async () => {
    const disk = new LosingDisk()
    const { driver, root } = await mount(disk)
    await writeBytes(root, "a.txt", new Uint8Array([1]))
    await driver.sync(0n)
    await writeBytes(root, "b.txt", new Uint8Array([2]))
    await driver.sync(0n)

    // GC reads the active slot, then the fallback; the fallback's root page meets the loss.
    disk.loseAfterMetaReads = 2
    const collected = await rejection(driver.collectGarbage())
    expect(collected).toBeInstanceOf(VfsOwnerLostError)
    expect(collected).toBe(disk.storageLoss)
    expect(await rejection(driver.sync(0n))).toBe(collected)
  })

  test("a volume whose storage is lost answers with the loss after it closes", async () => {
    const disk = new LosingDisk()
    const { driver, root } = await mount(disk)
    await writeBytes(root, "a.txt", new Uint8Array([1]))
    const loss = disk.lose()
    expect(await rejection(driver.sync(0n))).toBe(loss)
    await driver.release()

    expect(await rejection(driver.sync(0n))).toBe(loss)
    expect(await rejection(driver.collectGarbage())).toBe(loss)
    expect(await rejection(driver.rotateFallbackSlot())).toBe(loss)
  })
})
