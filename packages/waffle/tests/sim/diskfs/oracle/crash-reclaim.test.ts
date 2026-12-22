import { expect, test } from "bun:test"
import type { FaultingMemoryDisk } from "../../../../vfs/diskfs/disk.js"
import { DiskfsDriver } from "../../../../vfs/diskfs/engine.js"
import { CheckDepth, checkCrashImage } from "./checker.js"
import { DiskStepKind, type DiskStep, type DiskSteps } from "./disk-steps.js"
import { TestVolume } from "./harness.js"
import type { DiskHistory } from "./history.js"
import { inspectImage } from "./image.js"
import { CheckPhase, DiskProperty, type Violation } from "./properties.js"
import { StepDisk } from "./step-disk.js"

/** Crashes a disk before and after every request, and checks each image against the promises so far. */
class CrashAtEveryStep implements DiskSteps {
  readonly images: FaultingMemoryDisk[] = []
  readonly violations: Violation[] = []
  readonly kinds = new Set<DiskStep["kind"]>()
  private watched: { readonly disk: StepDisk; readonly history: DiskHistory } | undefined

  watch(disk: StepDisk, history: DiskHistory): void {
    this.watched = { disk, history }
  }

  async before({ kind }: DiskStep): Promise<undefined> {
    if (this.watched) this.kinds.add(kind)
    await this.crash()
  }

  async reply(): Promise<void> {
    await this.crash()
  }

  private async crash(): Promise<void> {
    if (!this.watched) return
    const image = await this.watched.disk.crashImage()
    this.images.push(image)
    this.violations.push(...(await checkCrashImage(this.watched.history, image)).violations)
  }
}

/** Delete the only file with data, then crash at every step of giving its extent back. */
async function crashWhileReclaiming() {
  const steps = new CrashAtEveryStep()
  const volume = await TestVolume.format(steps)
  await volume.create("kept")
  const gone = await volume.create("gone")
  await volume.write(gone, new Uint8Array(4096 * 3).fill(1))
  await volume.volume.sync()
  await volume.unlink("gone")
  await volume.volume.sync()
  steps.watch(volume.disk, volume.history)
  // The first collection only moves the older root on, which still held the deleted blocks.
  await volume.driver.collectGarbage()
  await volume.driver.collectGarbage()
  return { steps, history: volume.history }
}

async function halfReclaimed(images: readonly FaultingMemoryDisk[]) {
  const found: FaultingMemoryDisk[] = []
  for (const image of images) {
    const { leftovers } = await inspectImage(image)
    if (leftovers.some((what) => what.startsWith("extent"))) found.push(image)
  }
  return found
}

test("a crash at any step of a reclaim is recovered, and so is a crash of that recovery", async () => {
  const { steps, history } = await crashWhileReclaiming()
  expect(steps.kinds).toContain(DiskStepKind.RECLAIM)
  expect(steps.violations).toEqual([])
  const [image] = await halfReclaimed(steps.images)
  const { next } = await checkCrashImage(history, image!, { depth: CheckDepth.INSPECT })
  const recovery = new CrashAtEveryStep()
  const disk = await StepDisk.fromImage(image!, recovery, { onPublish: next!.publish })
  recovery.watch(disk, next!)
  await TestVolume.open(disk, next!)
  expect(recovery.kinds).toContain(DiskStepKind.RECLAIM)
  expect(recovery.violations).toEqual([])
  expect((await inspectImage(await disk.crashImage())).leftovers).toEqual([])
})

test("recovery.leftovers: the mount leaves an extent half reclaimed", async () => {
  const { steps, history } = await crashWhileReclaiming()
  const [image] = await halfReclaimed(steps.images)
  const { violations } = await checkCrashImage(history, image!, {
    mount: (disk) => DiskfsDriver.open(disk, { formatIfEmpty: false, readOnly: true }),
  })
  expect(violations).toEqual([
    {
      property: DiskProperty.LEFTOVERS,
      phase: CheckPhase.RECOVERED,
      detail: expect.stringMatching(/^extent \d+ remains$/),
    },
  ])
})
