import { describe, expect, test } from "bun:test"
import { decodeFileBlock, encodeFileBlock } from "../../../../vfs/diskfs/codec.js"
import { unpackPbn, type BlockAddress } from "../../../../vfs/diskfs/format.js"
import {
  KeyTag,
  encodeBytesKey,
  encodeDirEntryKey,
  encodeFileBlockKey,
  encodeReverseLinkKey,
} from "../../../../vfs/diskfs/keys.js"
import { BLOCK_SIZE, ROOT_CALLER } from "../../../../vfs/types.js"
import { checkCrashImage, checkLiveVolume } from "./checker.js"
import { DiskFaultKind, DiskStepKind, IMMEDIATE_STEPS, type DiskSteps } from "./disk-steps.js"
import { TestVolume, brokenIn, nameOf } from "./harness.js"
import { DiskHistory } from "./history.js"
import { isWalk, readSlots, walkRoot } from "./image-walk.js"
import { CheckPhase, DiskProperty } from "./properties.js"
import { StepDisk } from "./step-disk.js"
import { ImageEditor, newestSlot } from "./tamper.js"

/** Injects `fault` into the next root publication after `arm`. */
class NextPublish implements DiskSteps {
  private armed: DiskFaultKind | undefined

  arm(fault: DiskFaultKind): void {
    this.armed = fault
  }

  async before(step: Parameters<DiskSteps["before"]>[0]): Promise<DiskFaultKind | undefined> {
    if (step.kind !== DiskStepKind.PUBLISH) return undefined
    const fault = this.armed
    this.armed = undefined
    return fault
  }

  async reply(): Promise<void> {}
}

/** A disk whose flushes do nothing once `lying` is set, although it answers that they did. */
class LyingDisk extends StepDisk {
  lying = false

  override async publishRoot(sequence: bigint, slot: 0 | 1, bytes: Uint8Array): Promise<void> {
    if (!this.lying) return super.publishRoot(sequence, slot, bytes)
  }
}

/** A disk that puts the root in place without flushing the blocks below it. */
class UnorderedDisk extends StepDisk {
  unordered = false

  override async publishRoot(sequence: bigint, slot: 0 | 1, bytes: Uint8Array): Promise<void> {
    if (!this.unordered) return super.publishRoot(sequence, slot, bytes)
    this.overwriteDurableMeta(slot, bytes)
  }
}

/** Sends one write to a block of the volume's choosing, as an allocator that lost count would. */
class MisdirectingDisk extends StepDisk {
  victim: BlockAddress | undefined

  override async write(address: BlockAddress, bytes: Uint8Array): Promise<void> {
    const { victim } = this
    this.victim = undefined
    if (victim) await super.write(victim, bytes)
    return super.write(address, bytes)
  }
}

async function volumeWithFile(steps?: DiskSteps, disk?: (history: DiskHistory) => StepDisk) {
  const history = new DiskHistory()
  const made = disk?.(history) ?? new StepDisk(steps ?? IMMEDIATE_STEPS, history.diskEvents)
  const volume = await TestVolume.open(made, history)
  const file = await volume.create("file")
  await volume.write(file, new Uint8Array(9000).fill(1))
  await volume.volume.sync()
  return { volume, file }
}

test("a volume that synced its work passes every check", async () => {
  const { volume, file } = await volumeWithFile()
  const directory = await volume.create("lib", 1n, "directory")
  await volume.write(await volume.create("index.js", directory), nameOf("export {}"))
  await volume.volume.commitCompleteFile(new Uint8Array(5000).fill(2), directory, nameOf("a"), {
    opId: "install-a",
  })
  await volume.volume.sync()
  await volume.write(file, new Uint8Array(5000).fill(4), 100n)
  const image = await volume.disk.crashImage()
  const { violations, next } = await checkCrashImage(volume.history, image)
  expect(violations).toEqual([])
  expect(await checkLiveVolume(volume.driver, volume.history)).toEqual([])

  // The next mount starts from the image and can crash again.
  const disk = await StepDisk.fromImage(image, IMMEDIATE_STEPS, next!.diskEvents)
  const reopened = await TestVolume.open(disk, next!)
  await reopened.unlink("file")
  await reopened.volume.sync()
  expect(await reopened.brokenByCrash()).toEqual([])
})

test("a disk that crashes before its first root holds nothing, which is fine", async () => {
  const history = new DiskHistory()
  const disk = new StepDisk(IMMEDIATE_STEPS)
  expect(await brokenIn(history, await disk.crashImage())).toEqual([])
})

test("a torn first root loses nothing, since the volume was never saved", async () => {
  const steps = new NextPublish()
  const history = new DiskHistory()
  const disk = new StepDisk(steps, history.diskEvents)
  steps.arm(DiskFaultKind.TORN_SLOT)
  await expect(TestVolume.open(disk, history)).rejects.toThrow("torn")
  expect(await brokenIn(history, await disk.crashImage())).toEqual([])
})

describe("durability", () => {
  test("crash.sync-lost: a sync was acknowledged before anything was durable", async () => {
    let disk!: LyingDisk
    const { volume, file } = await volumeWithFile(undefined, ({ diskEvents }) => {
      disk = new LyingDisk(IMMEDIATE_STEPS, diskEvents)
      return disk
    })
    expect(await volume.brokenByCrash()).toEqual([])
    disk.lying = true
    await volume.write(file, new Uint8Array(10).fill(9))
    expect(await volume.brokenByCrash()).toEqual([])
    await volume.volume.sync()
    // The write and the sync both name a commit that never landed, which shows before the crash.
    const early = { property: DiskProperty.SYNC_LOST, phase: CheckPhase.LIVE }
    expect(volume.history.violations).toMatchObject([early, early])
    expect(await volume.brokenByCrash()).toEqual([DiskProperty.SYNC_LOST])
  })

  test("crash.sync-lost: the disk holds no root at all", async () => {
    const { volume } = await volumeWithFile()
    const empty = await new StepDisk(IMMEDIATE_STEPS).crashImage()
    expect(await brokenIn(volume.history, empty)).toEqual([DiskProperty.SYNC_LOST])
  })

  test("image.root-record: the root was durable before the blocks below it", async () => {
    let disk!: UnorderedDisk
    const { volume, file } = await volumeWithFile(undefined, ({ diskEvents }) => {
      disk = new UnorderedDisk(IMMEDIATE_STEPS, diskEvents)
      return disk
    })
    disk.unordered = true
    await volume.write(file, new Uint8Array(10).fill(9))
    await volume.volume.sync()
    const claimed: DiskProperty[] = [DiskProperty.SYNC_LOST]
    expect(await volume.brokenByCrash()).toEqual(claimed.concat(DiskProperty.ROOT_RECORD))
    // The same image is sound if the unflushed blocks happen to survive.
    expect(await volume.brokenByCrash(() => true)).toEqual(claimed)
  })

  test("sync.coverage: the receipt leaves out an operation that was answered before", async () => {
    const { volume, file } = await volumeWithFile()
    const stale = await volume.volume.sync()
    await volume.write(file, new Uint8Array(10).fill(9))
    volume.history.acknowledge(stale, volume.history.highestAnswered)
    expect(volume.history.violations.map(({ property }) => property)).toEqual([
      DiskProperty.SYNC_COVERAGE,
    ])
  })

  test("image.data-blocks: a live block was written over while its root is current", async () => {
    const steps = new NextPublish()
    let disk!: MisdirectingDisk
    const { volume, file } = await volumeWithFile(undefined, ({ diskEvents }) => {
      disk = new MisdirectingDisk(steps, diskEvents)
      return disk
    })
    disk.victim = await addressOf(disk, "file data")
    await volume.write(file, new Uint8Array(4096).fill(9))
    steps.arm(DiskFaultKind.META_FLUSH)
    await expect(volume.volume.sync()).rejects.toThrow("meta flush")
    // The new data is flushed and the old root is current.
    expect(await volume.brokenByCrash()).toEqual([DiskProperty.DATA_BLOCKS])
  })

  test("a failed meta flush alone breaks nothing", async () => {
    const steps = new NextPublish()
    const { volume, file } = await volumeWithFile(steps)
    await volume.write(file, new Uint8Array(4096).fill(9))
    steps.arm(DiskFaultKind.META_FLUSH)
    await expect(volume.volume.sync()).rejects.toThrow("meta flush")
    expect(await volume.brokenByCrash()).toEqual([])
    expect(await checkLiveVolume(volume.driver, volume.history)).toEqual([])
  })

  test("a torn slot may fall back to the older root", async () => {
    const steps = new NextPublish()
    const { volume, file } = await volumeWithFile(steps)
    await volume.write(file, new Uint8Array(4096).fill(9))
    steps.arm(DiskFaultKind.TORN_SLOT)
    await expect(volume.volume.sync()).rejects.toThrow("torn")
    expect(await volume.brokenByCrash()).toEqual([])
  })

  test("crash.sync-lost: a torn slot of an acknowledged root may not fall back", async () => {
    const { volume } = await volumeWithFile()
    const image = await volume.disk.crashImage()
    image.corruptDurableMeta(await newestSlot(image))
    expect(await brokenIn(volume.history, image)).toEqual([DiskProperty.SYNC_LOST])
  })

  test("a publication whose reply is lost may survive or not, but only as a whole", async () => {
    const steps = new NextPublish()
    const { volume } = await volumeWithFile(steps)
    steps.arm(DiskFaultKind.REPLY_LOST)
    const install = volume.volume.commitCompleteFile(nameOf("new"), 1n, nameOf("installed"), {
      opId: "lost-reply",
    })
    await expect(install).rejects.toThrow("Injected")
    const image = await volume.disk.crashImage()
    expect(await brokenIn(volume.history, image)).toEqual([])
    const { newest } = await readSlots(image)
    expect(newest!.commitSequence).toBeGreaterThan(volume.history.durabilityClaim().commit)
  })
})

/** The first block of the newest root that is used as `use`. */
async function addressOf(disk: StepDisk, use: string): Promise<BlockAddress> {
  const image = disk.cloneAfterCrash()
  const { newest } = await readSlots(image)
  const walk = await walkRoot(image, newest!)
  if (!isWalk(walk)) throw new Error(walk.detail)
  const found = Array.from(walk.uses).find(([, what]) => what === use)
  return unpackPbn(found![0])
}

describe("a root that says something else than what was applied", () => {
  const cases: readonly (readonly [
    DiskProperty,
    string,
    (edit: ImageEditor, file: bigint) => Promise<unknown>,
  ])[] = [
    [
      DiskProperty.UNKNOWN_ROOT,
      "no commit had this number",
      (edit) => edit.seal({}, { commitSequence: edit.superblock.commitSequence + 5n }),
    ],
    [
      DiskProperty.NAMES,
      "a file has another name",
      async (edit, file) => {
        const { dirEntries, reverseLinks } = edit.roots
        const old = encodeDirEntryKey(1n, nameOf("file"))
        const entry = await edit.btree.get(dirEntries, old)
        const without = await edit.btree.delete(dirEntries, old)
        const renamed = encodeDirEntryKey(1n, nameOf("fike"))
        edit.roots.dirEntries = await edit.btree.put(without, renamed, entry!)
        const unlinked = await edit.btree.delete(
          reverseLinks,
          encodeReverseLinkKey(file, 1n, nameOf("file")),
        )
        edit.roots.reverseLinks = await edit.btree.put(
          unlinked,
          encodeReverseLinkKey(file, 1n, nameOf("fike")),
          new Uint8Array(),
        )
        await edit.seal()
      },
    ],
    [
      DiskProperty.METADATA,
      "a file has another mode",
      async (edit, file) => {
        await edit.editInode(file, (inode) => (inode.mode = 0o600))
        await edit.seal()
      },
    ],
    [
      DiskProperty.BYTES,
      "a block has other bytes and a matching checksum",
      async (edit, file) => {
        const key = encodeFileBlockKey(file, 0n)
        const { ref } = decodeFileBlock((await edit.btree.get(edit.roots.fileBlocks, key))!)
        const { crc } = edit.overwriteData(ref.pbn, new Uint8Array(BLOCK_SIZE).fill(8))
        const value = encodeFileBlock({ ref: { ...ref, crc } })
        edit.roots.fileBlocks = await edit.btree.put(edit.roots.fileBlocks, key, value)
        await edit.seal()
      },
    ],
    [
      DiskProperty.RECEIPTS,
      "a receipt is gone",
      async (edit) => {
        const key = encodeBytesKey(KeyTag.RECEIPT, nameOf("install"))
        edit.roots.receipts = await edit.btree.delete(edit.roots.receipts, key)
        await edit.seal()
      },
    ],
  ]

  test.each(cases)("%s: %s", async (property, _defect, plant) => {
    const { volume, file } = await volumeWithFile()
    await volume.volume.commitCompleteFile(nameOf("x"), 1n, nameOf("x"), { opId: "install" })
    // Rewrite the pages both roots share, so an edit of one leaves the other alone.
    await volume.write(file, new Uint8Array(9000).fill(2))
    await volume.unlink("x")
    await volume.volume.sync()
    const image = await volume.disk.crashImage()
    expect(await brokenIn(volume.history, image)).toEqual([])
    await plant(await ImageEditor.open(image), file)
    expect(await brokenIn(volume.history, image)).toEqual([property])
  })

  test("history.replies: the volume changed something nobody asked for", async () => {
    const { volume, file } = await volumeWithFile()
    await volume.driver.apply(ROOT_CALLER, { kind: "chmod", inode: file, mode: 0o600 })
    await volume.volume.sync()
    expect(await volume.brokenByCrash()).toEqual([DiskProperty.REPLIES])
  })

  test("live.reads: a running volume shows other metadata than it was given", async () => {
    const { volume, file } = await volumeWithFile()
    expect(await checkLiveVolume(volume.driver, volume.history)).toEqual([])
    const times = { atimeNs: 0n, mtimeNs: 0n, ctimeNs: 0n }
    const owner = { mode: 0o600, uid: 5, gid: 5, inodeSeal: false, treeSeal: false }
    await volume.driver.restoreArchiveMetadata(file, { ...times, ...owner })
    const found = await checkLiveVolume(volume.driver, volume.history)
    expect(new Set(found.map(({ property }) => property))).toEqual(
      new Set([DiskProperty.LIVE_READS]),
    )
  })
})
