import { DiskfsDriver } from "../../../vfs/diskfs/engine.js"
import { isVfsErrnoError } from "../../../vfs/errno.js"
import { checkLiveVolume } from "./oracle/checker.js"
import type { Violation } from "./oracle/properties.js"
import { RandomOperations } from "./oracle/random-operations.js"
import { RecordedVolume } from "./oracle/recorded-volume.js"
import { attachDisk, type DiskSetup } from "./simulated-disk.js"
import { openSwept } from "./sweep/sweep-driver.js"

export { checkDisk, crashDisk } from "./simulated-disk.js"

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
  const { maxBlocks, sweep } = setup
  const open = () => DiskfsDriver.open(disk, { formatIfEmpty: true, maxBlocks })
  try {
    const driver = await (sweep ? openSwept(sweep, open) : open())
    volume = new RecordedVolume(driver, history, maxBlocks)
    const existing = history.expectedAt(history.highestAnswered).candidates[0]?.tree()
    operations = new RandomOperations({ driver, volume }, draw, existing)
    return true
  } catch (error) {
    history.blameDisk(error, "a mount", 0)
    return refused(error)
  }
}

/** One change of the volume, chosen by `numbers`. False when the volume refused it. */
export async function change(numbers: readonly number[]): Promise<boolean> {
  tape = numbers.values()
  return draw(EMPTY_ODDS) === 1 ? operations.empty() : operations.step()
}

/** Leave nothing in the volume, and give its extents back to the disk. */
export function empty(): Promise<boolean> {
  return operations.empty()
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

/** Save everything. False when the disk could not. */
export async function sync(): Promise<boolean> {
  try {
    await volume.sync()
    return true
  } catch (error) {
    return refused(error)
  }
}

export function release(): Promise<void> {
  return volume.driver.release()
}
