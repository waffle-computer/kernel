import { DiskfsDriver } from "../../../vfs/diskfs/engine.js"
import { NodeKinds } from "../../../core/node-kinds.js"
import { isVfsErrnoError } from "../../../vfs/errno.js"
import { MutationKind } from "../../../vfs/types.js"
import { checkLiveVolume } from "./oracle/checker.js"
import type { Violation } from "./oracle/properties.js"
import { RandomOperations } from "./oracle/random-operations.js"
import { readEntries, RecordedVolume } from "./oracle/recorded-volume.js"
import { attachDisk, type DiskSetup } from "./simulated-disk.js"

export { crashDisk } from "./simulated-disk.js"

/** One in this many changes empties the volume. */
const EMPTY_ODDS = 12

let volume: RecordedVolume
let operations: RandomOperations
/** The numbers the change under way draws from. Past its end every draw is 0. */
let tape: Iterator<number>

function draw(below: number): number {
  const next = tape.next()
  return next.done ? 0 : next.value % below
}

/** Open the volume with the shipped driver. False when the disk refused it. */
export async function mount(setup: DiskSetup): Promise<boolean> {
  const { disk, history } = await attachDisk(setup)
  try {
    const { maxBlocks } = setup
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, maxBlocks })
    volume = new RecordedVolume(driver, history)
    const existing = history.expectedAt(driver.currentMutationSeq()).candidates[0]?.tree()
    operations = new RandomOperations({ driver, volume }, draw, existing)
    return true
  } catch (error) {
    return refused(error)
  }
}

/** One change of the volume, chosen by `numbers`. False when the volume refused it. */
export async function change(numbers: readonly number[]): Promise<boolean> {
  tape = numbers.values()
  if (draw(EMPTY_ODDS) !== 1) return operations.step()
  try {
    await emptyVolume()
    return true
  } catch (error) {
    return refused(error)
  }
}

/**
 * Delete every file and collect, which gives whole extents back to the disk. The first collection
 * only moves the older root on, which still holds the deleted blocks.
 */
async function emptyVolume(): Promise<void> {
  const { driver } = volume
  const directories = [driver.rootInode]
  for (const parent of directories) {
    for (const { name, ino, kind } of await readEntries(driver, parent)) {
      if (kind === NodeKinds.DIRECTORY) directories.push(ino)
      else await volume.apply({ kind: MutationKind.UNLINK, parent, name }).catch(refused)
    }
  }
  await volume.sync()
  await driver.collectGarbage()
  await driver.collectGarbage()
}

/** A refusal is an answer. Anything else is a defect, and fails the run. */
function refused(error: unknown): false {
  if (isVfsErrnoError(error)) return false
  throw error
}

/** Compare the running volume with everything it answered. */
export function checkLive(): Promise<readonly Violation[]> {
  return checkLiveVolume(volume.driver, volume.history)
}

export async function sync(): Promise<void> {
  await volume.sync()
}

export function release(): Promise<void> {
  return volume.driver.release()
}
