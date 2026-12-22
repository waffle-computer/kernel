import { DiskfsDriver } from "../../../vfs/diskfs/engine.js"
import { Errno, isVfsErrnoError } from "../../../vfs/errno.js"
import { BLOCK_SIZE, MutationKind } from "../../../vfs/types.js"
import { RESERVE_BYTES } from "../../../vfs/diskfs/commit/space-reserve.js"
import type { Reached } from "./oracle/append-watch.js"
import { nameOf } from "./oracle/harness.js"
import { CheckPhase, DiskProperty, type Violation } from "./oracle/properties.js"
import { checkQuietVolume } from "./oracle/quiet-volume.js"
import { ROOT_INODE } from "./oracle/random-draws.js"
import { RandomOperations } from "./oracle/random-operations.js"
import { RecordedVolume } from "./oracle/recorded-volume.js"
import { DiskWitness } from "./oracle/witnesses.js"
import { attachDisk, type AttachedDisk, type DiskSetup } from "./simulated-disk.js"

export { checkDisk, crashDisk } from "./simulated-disk.js"

/** One in this many changes empties the volume, one fills it, and one is up to the rest of the site. */
const SPECIAL_ODDS = 14
const Special = { EMPTY: 1, SITE: 2, FILL: 3 } as const

/** Blocks that the rest of a site leaves: all of them, none, or enough for a part of a long write. */
const LEFT = [1_000_000, 0, 20, 100, 200, 400]
const EVERYTHING = 1_000_000

/** One in this many changes comes after the rest of a busy site stored or deleted something. */
const BUSY_ODDS = 4
/** The most blocks a busy site leaves: enough for two parts of a long write, but not for three. */
const MOST_LEFT_BUSY = 200

/** Whole files that fill a volume with a limit. */
const FILLER_BYTES = 200_000
const MOST_FILLERS = 64
/** Few enough that the files with the usual names nearly fill a volume, and more changes free them. */
const FILES_THAT_FILL = 6

let volume: RecordedVolume
let attached: AttachedDisk
/** 0 is the shipped limit, which nothing here reaches. */
let maxBlocks = 0
/** Whether the rest of the site stores and deletes things all the time. */
let isSiteBusy = false
let operations: RandomOperations
let reached: Reached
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
  readonly isSiteBusy: boolean
  /** Which kinds of operations it is asked for; see `RandomOperations`. */
  readonly mix: readonly number[]
}

/** Open the volume with the shipped driver. False when the disk refused it. */
export async function mount(setup: DiskSetup, use: MountUse): Promise<boolean> {
  const { isForgetful, mix } = use
  isSiteBusy = use.isSiteBusy
  attached = await attachDisk(setup)
  reached = (state) => setup.crashes.reached(state)
  const { disk, history } = attached
  try {
    maxBlocks = Number(setup.maxBlocks ?? 0n)
    const options = { formatIfEmpty: true, maxBlocks: setup.maxBlocks }
    const caches = isForgetful ? SMALL_CACHES : {}
    const driver = await DiskfsDriver.open(disk, { ...options, ...caches })
    volume = new RecordedVolume(driver, history, setup.maxBlocks)
    const existing = history.expectedAt(driver.currentMutationSeq()).candidates[0]?.tree()
    operations = new RandomOperations({ driver, volume, disk, reached }, draw, existing, mix)
    return true
  } catch (error) {
    history.blameDisk(error, "a mount", 0)
    return refused(error)
  }
}

/** One change of the volume, chosen by `numbers`. False when the volume refused it. */
export async function change(numbers: readonly number[]): Promise<boolean> {
  const done = await changeBy(numbers)
  const held = (attached.site?.heldBack ?? 0) * BLOCK_SIZE
  if (done && held > 0 && held < RESERVE_BYTES) reached(DiskWitness.RESERVE_SHORT)
  return done
}

async function changeBy(numbers: readonly number[]): Promise<boolean> {
  tape = numbers.values()
  const { site } = attached
  if (site && isSiteBusy && draw(BUSY_ODDS) === 1) site.leave(draw(MOST_LEFT_BUSY))
  const special = draw(SPECIAL_ODDS)
  if (special === Special.EMPTY) return operations.empty(draw(2) === 1)
  if (special === Special.FILL && maxBlocks > 0) {
    return operations.fill((maxBlocks * BLOCK_SIZE) / FILES_THAT_FILL)
  }
  if (special !== Special.SITE || !site) return operations.step()
  site.leave(LEFT[draw(LEFT.length)]!)
  return true
}

/** Most volumes hold many files by the time that something goes wrong. */
export async function unpack(): Promise<void> {
  await operations.unpack()
  await sync()
}

/** Leave nothing in the volume, and give its extents back to the disk, unless `isRead` meanwhile. */
export async function empty(isRead: boolean): Promise<boolean> {
  if (isRead) await operations.pinRecent()
  return operations.empty(isRead)
}

/** Why the volume refused the last operation it refused. */
export function lastRefusal(): string {
  return operations.lastRefusal
}

/** Write a few files, or `toTheLimit` until the volume takes no more. */
export async function fill(toTheLimit: boolean): Promise<void> {
  const count = toTheLimit ? MOST_FILLERS : 1
  for (let index = 0; index < count; index++) if (!(await writeFiller(`filler-${index}`))) return
}

async function writeFiller(name: string): Promise<boolean> {
  const bytes = new Uint8Array(FILLER_BYTES).fill(5)
  try {
    const options = { durable: false }
    const { targetIno } = await volume.commitCompleteFile(bytes, ROOT_INODE, nameOf(name), options)
    operations.noteFile(targetIno)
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
  await operations.write().catch(refused)
  await sync()
  return true
}

/** A refusal is an answer. Anything else is a defect, and fails the run. */
function refused(error: unknown): false {
  if (isVfsErrnoError(error)) return false
  throw error
}

/** Compare the volume, which nobody is changing, with everything it answered. */
export async function look(): Promise<readonly Violation[]> {
  const wasBroken = volume.driver.isFaulted
  const violations = await checkQuietVolume(volume, attached.disk)
  await operations.readAllPinned()
  // It broke under these reads, and has to show its last saved state from now on.
  if (volume.driver.isFaulted === wasBroken) return violations
  return violations.concat(await checkQuietVolume(volume, attached.disk))
}

/** The disk goes away for good. */
export function loseDisk(): void {
  attached.disk.lose()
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
