import { DiskfsDriver } from "../../../vfs/diskfs/engine.js"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.js"
import { BLOCK_SIZE, MutationKind } from "../../../vfs/types.js"
import { RESERVE_BYTES } from "../../../vfs/diskfs/commit/space-reserve.js"
import { nameOf } from "./oracle/harness.js"
import { CheckPhase, DiskProperty, type Violation } from "./oracle/properties.js"
import { checkQuietVolume } from "./oracle/quiet-volume.js"
import { ROOT_INODE } from "./oracle/random-draws.js"
import { RandomOperations } from "./oracle/random-operations.js"
import { RecordedVolume } from "./oracle/recorded-volume.js"
import { attachDisk, type AttachedDisk, type DiskSetup } from "./simulated-disk.js"

export { crashDisk } from "./simulated-disk.js"

/** One in this many changes empties the volume, and one is up to the rest of the site. */
const SPECIAL_ODDS = 12
const Special = { EMPTY: 1, SITE: 2 } as const

/** Blocks that the rest of a site stores. The last is more than any site has. */
const ELSEWHERE = [0, 100, 4_000, 1_000_000]
const EVERYTHING = 1_000_000

/** Whole files that fill a volume with a limit. */
const FILLER_BYTES = 200_000
const MOST_FILLERS = 64

let volume: RecordedVolume
let attached: AttachedDisk
let operations: RandomOperations
/** The numbers the change under way draws from. Past its end every draw is 0. */
let tape: Iterator<number> = [].values()

function draw(below: number): number {
  const next = tape.next()
  return next.done ? 0 : next.value % below
}

/** So little that the volume keeps only what it is about to use. */
const SMALL_CACHES = { nodeCacheLimit: 1, dataCacheLimit: 0 }

/** How one mount is used. */
export interface MountUse {
  readonly isForgetful: boolean
  /** Which kinds of operations it is asked for; see `RandomOperations`. */
  readonly mix: number
}

/** Open the volume with the shipped driver. False when the disk refused it. */
export async function mount(setup: DiskSetup, { isForgetful, mix }: MountUse): Promise<boolean> {
  attached = await attachDisk(setup)
  const { disk, history } = attached
  try {
    const { maxBlocks } = setup
    const caches = isForgetful ? SMALL_CACHES : {}
    const driver = await DiskfsDriver.open(disk, { formatIfEmpty: true, maxBlocks, ...caches })
    volume = new RecordedVolume(driver, history)
    const existing = history.expectedAt(driver.currentMutationSeq()).candidates[0]?.tree()
    operations = new RandomOperations({ driver, volume, disk }, draw, existing, mix)
    return true
  } catch (error) {
    return refused(error)
  }
}

/** One change of the volume, chosen by `numbers`. False when the volume refused it. */
export async function change(numbers: readonly number[]): Promise<boolean> {
  tape = numbers.values()
  const special = draw(SPECIAL_ODDS)
  if (special === Special.EMPTY) return operations.empty()
  if (special !== Special.SITE || !attached.site) return operations.step()
  attached.site.storeElsewhere(ELSEWHERE[draw(ELSEWHERE.length)]!)
  return true
}

/** Leave nothing in the volume, and give its extents back to the disk. */
export function empty(): Promise<boolean> {
  return operations.empty()
}

/** Write a few files, or `toTheLimit` until the volume takes no more. */
export async function fill(toTheLimit: boolean): Promise<void> {
  const count = toTheLimit ? MOST_FILLERS : 1
  for (let index = 0; index < count; index++) if (!(await writeFiller(`filler-${index}`))) return
}

async function writeFiller(name: string): Promise<boolean> {
  const bytes = new Uint8Array(FILLER_BYTES).fill(5)
  try {
    await volume.commitCompleteFile(bytes, ROOT_INODE, nameOf(name), { durable: false })
    return true
  } catch (error) {
    return refused(error)
  }
}

/**
 * Let the rest of the site take all the room there is, and leave a change waiting that finds none.
 * False when the volume holds no room back.
 */
export async function fillSite(): Promise<boolean> {
  const { site } = attached
  if (!site || site.heldBack * BLOCK_SIZE < RESERVE_BYTES) return false
  site.storeElsewhere(EVERYTHING)
  await operations.write()
  await sync()
  return true
}

/** A refusal is an answer. Anything else is a defect, and fails the run. */
function refused(error: unknown): false {
  if (isVfsErrnoError(error)) return false
  throw error
}

/** Compare the volume, which nobody is changing, with everything it answered. */
export function look(): Promise<readonly Violation[]> {
  return checkQuietVolume(volume, attached.disk)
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

/**
 * The disk is well again. The first sync may still hear of an earlier fault. The next one has to
 * save everything, unless the volume broke or is full.
 */
export async function recover(): Promise<readonly Violation[]> {
  if (await sync()) return []
  try {
    await volume.apply({ kind: MutationKind.CHMOD, inode: ROOT_INODE, mode: 0o755 })
    await volume.sync()
    return []
  } catch (error) {
    if (!isVfsErrnoError(error)) throw error
    if (volume.driver.isFaulted || error.errno === Errno.ENOSPC) return []
    const detail = `a sync still fails on a disk that is well again: ${error.message}`
    return [{ property: DiskProperty.ALLOCATION, phase: CheckPhase.LIVE, detail }]
  }
}

/** Close the volume. What it answered is safe once that succeeds, unless it broke before. */
export async function release(): Promise<boolean> {
  const { driver, history } = volume
  const answered = history.highestAnswered
  if (driver.isFaulted) return driver.release().then(() => true, refused)
  try {
    await driver.release()
  } catch (error) {
    return refused(error)
  }
  const throughMutation = history.savedThrough(driver.currentCommitSequence)
  history.acknowledge({ commit: driver.currentCommitSequence, throughMutation }, answered)
  return true
}
