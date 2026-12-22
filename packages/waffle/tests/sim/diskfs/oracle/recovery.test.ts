import { describe, expect, test } from "bun:test"
import { DiskfsDriver } from "../../../../vfs/diskfs/engine.js"
import type { FaultingMemoryDisk } from "../../../../vfs/diskfs/disk.js"
import { CorruptDiskError } from "../../../../vfs/diskfs/format.js"
import { VfsErrorCode } from "../../../../vfs/shared/error-code.js"
import { Errno, VfsErrnoError } from "../../../../vfs/errno.js"
import { checkCrashImage } from "./checker.js"
import { TestVolume, nameOf } from "./harness.js"
import { inspectImage } from "./image.js"
import { CheckPhase, DiskProperty } from "./properties.js"
import type { MountVolume } from "./recovery.js"

const mount: MountVolume = (disk, maxBlocks) =>
  DiskfsDriver.open(disk, { formatIfEmpty: false, autoGc: false, maxBlocks })

/** A crash with an open unlinked file and an unfinished stage, both saved. */
async function crashWithLeftovers() {
  const volume = await TestVolume.format()
  const open = await volume.create("open")
  await volume.write(open, new Uint8Array(6000).fill(1))
  volume.driver.retainOpen(open)
  await volume.unlink("open")
  const stage = await volume.volume.openFileStage()
  await volume.volume.appendFileStage(stage, new Uint8Array(9000).fill(2))
  await volume.volume.commitCompleteFile(nameOf("x"), 1n, nameOf("kept"), { opId: "install" })
  return { volume, image: await volume.disk.crashImage() }
}

async function recoveredWith(
  { volume, image }: { readonly volume: TestVolume; readonly image: FaultingMemoryDisk },
  mountVolume: MountVolume,
) {
  const { violations } = await checkCrashImage(volume.history, image, { mount: mountVolume })
  return violations.map(({ property, phase }) => ({ property, phase }))
}

test("a mount cleans up orphans and stages, takes new work and survives another crash", async () => {
  const { volume, image } = await crashWithLeftovers()
  const { leftovers } = await inspectImage(image)
  expect(leftovers).toHaveLength(2)
  expect(await recoveredWith({ volume, image }, mount)).toEqual([])
})

test("a full volume passes, since it still takes a delete", async () => {
  const volume = await TestVolume.format(undefined, 1024n)
  const fill = async () => {
    for (let index = 0; ; index++) {
      const file = await volume.create(`f${index}`)
      await volume.write(file, new Uint8Array(4096 * 60).fill(index))
    }
  }
  await expect(fill()).rejects.toMatchObject({ errno: Errno.ENOSPC })
  await volume.volume.sync()
  expect(await volume.brokenByCrash()).toEqual([])
})

describe("a faulty recovery is found under its own name", () => {
  const phase = CheckPhase.RECOVERED
  const faulty: readonly (readonly [DiskProperty, string, MountVolume])[] = [
    [
      DiskProperty.MOUNT,
      "the mount refuses the image",
      async () => {
        throw new CorruptDiskError(VfsErrorCode.CorruptDisk, "refused")
      },
    ],
    [
      DiskProperty.LEFTOVERS,
      "the mount leaves the orphan and the stage",
      (disk) => DiskfsDriver.open(disk, { formatIfEmpty: false, readOnly: true }),
    ],
    [
      DiskProperty.ALLOCATION,
      "the volume says it has room and takes nothing",
      async (disk, maxBlocks) => {
        const driver = await mount(disk, maxBlocks)
        driver.apply = async () => {
          throw new VfsErrnoError(Errno.ENOSPC, "no room")
        }
        return driver
      },
    ],
    [
      DiskProperty.RECONCILE,
      "the volume forgot an operation whose receipt it has",
      async (disk, maxBlocks) => {
        const driver = await mount(disk, maxBlocks)
        driver.reconcile = async () => undefined
        return driver
      },
    ],
    [
      DiskProperty.RECONCILE,
      "the volume answers with another version than its receipt has",
      async (disk, maxBlocks) => {
        const driver = await mount(disk, maxBlocks)
        const reconcile = driver.reconcile.bind(driver)
        driver.reconcile = async (...asked) => {
          const receipt = await reconcile(...asked)
          return receipt && { ...receipt, bindingDigest: new Uint8Array(32) }
        }
        return driver
      },
    ],
  ]

  test.each(faulty)("%s: %s", async (property, _defect, mountVolume) => {
    const found = await recoveredWith(await crashWithLeftovers(), mountVolume)
    expect(found.length).toBeGreaterThan(0)
    for (const entry of found) expect(entry).toEqual({ property, phase })
  })

  test("crash.sync-lost: work synced after recovery is gone after the second crash", async () => {
    const crash = await crashWithLeftovers()
    const found = await recoveredWith(crash, async (disk, maxBlocks) => {
      const driver = await mount(disk, maxBlocks)
      const sync = driver.sync.bind(driver)
      driver.sync = async (through) => {
        const receipt = await sync(through)
        return { ...receipt, throughMutation: receipt.throughMutation + 1n }
      }
      return driver
    })
    expect(found).toEqual([{ property: DiskProperty.SYNC_LOST, phase: CheckPhase.SECOND_CRASH }])
  })
})
