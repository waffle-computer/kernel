/**
 * The disk Worker of a mounted volume, in one Worker with its programs. Only this file knows how that part gets to the tables and
 * hears that it has given the lock back.
 */
import { DISK_OWNER, USER } from "../../../kernel/tables/layout.ts"
import { DiskHold, END, FileState, Head } from "../../../kernel/tables/store.ts"
import { eachRecord, Saved, SavedName, TYPE_SHIFT } from "../../../store/log/records.ts"
import { FileType } from "../../../kernel/tables/files.ts"
import { SharedLock } from "../../kernel/core.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { HandleLost } from "../../../store/disk/disk-file.ts"
import { fileState, forgetLoss, letGo, lostSince, takeBack } from "../../../store/disk/disk-hold.ts"
import { runDisk, type DiskSleep, type OpenFile } from "../../../store/disk/disk-loop.ts"
import type { Emptied } from "../../../store/disk/emptied.ts"
import type { MakeHelpers } from "../../../store/disk/helpers.ts"
import { readInode } from "../../../store/disk/index.ts"
import { rescueLater, rescueVolume } from "../../../store/disk/rescue.ts"
import { R } from "../../../store/disk/root.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import type { Answering, CoreTables, Tables } from "./calls.ts"
import { dateOf } from "./states.ts"

/** The number by which the lock knows the disk Worker. */
const DISK = DISK_OWNER + 1

/** The time of a Worker that sleeps without giving its turn away. */
export interface Clock {
  now: number
  /** How far the date is from where it was when the volume was made, beyond the time that has passed. */
  ahead: number
}
/** Time that has passed in timers. The clock of the programs does not know it. */
const waited = performance.now.bind(performance)

/** The folder that each mount empties, once `emptyOld` has said how many files it began with. No program touches it. */
export const OLD = "/old"
/** Its mode is the one that a test's folders have, as far as a picture shows it. */
const EMPTIED: Emptied = { name: OLD.slice(1), mode: 0o755, owner: USER }
let oldFiles = 0
export function emptyOld(files: number): void {
  oldFiles = files
}
export const oldFilesThere = (): number => oldFiles
/** It has folders with so many files each. The tables have room for the names of one. */
export const OLD_FOLDER = 50

/** What the disk Worker needs from the page. */
interface DiskWaits {
  readonly sleep: DiskSleep
  /** The disk Worker is between two steps in memory, and others go on. */
  pause(): void
  /** The volume's lock, which can take as long as another tab has it. */
  takeLock(): Promise<void>
}

export interface MountOptions {
  readonly file: OpenFile
  readonly pages: number
  readonly checkpointAt: number
  readonly clock: Clock
  /** Only read what is left of a damaged volume. */
  readonly isRescue?: boolean
  /** Only read the commits after a gap. */
  readonly isLater?: boolean
}

/** What happens when a Worker gives the store's lock back. Between two such stretches others can change everything. */
let onUnlocked = (): void => {}
const { drop } = SharedLock.prototype
SharedLock.prototype.drop = function dropAndPause(): void {
  drop.call(this)
  onUnlocked()
}

interface Opened {
  readonly disk: SharedDisk
  /** Only a rescue can miss something. This one says that it has every part of the tree and of the log. */
  readonly saysAllIsThere: boolean
}
function open(
  { memory, at }: Tables,
  make: MakeHelpers,
  { file, isRescue, isLater }: MountOptions,
): Opened {
  if (isLater)
    return { disk: rescueLater(memory, at, DISK, file, make)!.disk, saysAllIsThere: true }
  if (isRescue) {
    const { disk, missing } = rescueVolume(memory, at, DISK, file, make)
    return { disk, saysAllIsThere: missing.nodes === 0 && !missing.isLogCut }
  }
  const emptied = oldFiles > 0 ? EMPTIED : undefined
  return {
    disk: openVolume(memory, at, DISK, file, undefined, emptied, make),
    saysAllIsThere: true,
  }
}

/** The number of each file that these records tell of, in whatever way. */
export function filesIn(records: Int32Array): ReadonlySet<number> {
  const files = new Set<number>()
  const add = (file: number): void => {
    files.add(file)
  }
  eachRecord(records, {
    drop: add,
    unname: add,
    inode: add,
    name(directory, _cookie, words, at) {
      add(directory)
      add(words[at + SavedName.CHILD]!)
    },
    text: add,
    placed: add,
  })
  return files
}

export class DiskSide implements Answering {
  readonly saysAllIsThere: boolean
  /** Since when saved changes are missing or may be, as the page has heard with the mount or later. */
  lostSince: number | undefined
  /** It hears that later. */
  onDoubt = (): void => {}
  /** True while the disk Worker is at work, so that a call cannot wait for it. */
  private isBusy = false
  protected readonly disk: SharedDisk
  /** Whoever waits for the disk looks again. */
  protected readonly wakeWaiters: () => void
  protected readonly w: Int32Array
  private readonly file: OpenFile

  constructor(
    protected readonly tables: CoreTables,
    options: MountOptions,
  ) {
    const { memory, at } = tables
    const { file, checkpointAt, clock } = options
    this.file = file
    performance.now = () => clock.now + waited()
    Date.now = () => dateOf(clock)
    const { make, answered } = tables.diskParts(() => onUnlocked())
    const { disk, saysAllIsThere } = open(tables, make, options)
    this.disk = disk
    this.wakeWaiters = answered
    this.saysAllIsThere = saysAllIsThere
    this.w = new Int32Array(memory, at.base * Int32Array.BYTES_PER_ELEMENT)
    disk.checkpointAt = checkpointAt
    this.lostSince = lostSince(this.w)
    disk.onDoubt = () => {
      this.lostSince = lostSince(this.w)
      this.onDoubt()
    }
  }

  /** Closed for another tab. */
  get isAway(): boolean {
    return fileState(this.w) !== FileState.OPEN
  }
  letGo(): void {
    letGo(this.w)
  }
  takeBack(): void {
    takeBack(this.w)
  }
  forgetLoss(): void {
    forgetLoss(this.w)
  }
  /** Asked for again, asleep, and still said to be closed. */
  get isStuck(): boolean {
    return this.isAway && this.w[Head.DISK_HOLD] === DiskHold.KEEP
  }
  /** Nothing is ever saved again. */
  get hasFailed(): boolean {
    return this.w[Head.FAILED] !== 0
  }
  /** The mount is over because the file ended again and again. */
  get isBroken(): boolean {
    return fileState(this.w) === FileState.BROKEN
  }
  /** The mount is over because somebody else is said to have the volume, or the site's data to be gone. */
  get isGivenUp(): boolean {
    const state = fileState(this.w)
    return state === FileState.CHANGED || state === FileState.CLEARED
  }
  set checkpointAt(bytes: number) {
    this.disk.checkpointAt = bytes
  }
  get trees(): number {
    return this.disk.checkpoints
  }

  /** Commits after a gap that can still be read, by their numbers. */
  get later(): readonly number[] {
    return this.disk.loss?.later.groups.map(({ number }) => number) ?? []
  }
  /** The numbers of all files in those commits. Two attempts can have the same group number, so that one does not say which files are there. */
  get laterFiles(): ReadonlySet<number> {
    const groups = this.disk.loss?.later.groups ?? []
    return new Set(groups.flatMap(({ words }) => Array.from(filesIn(words))))
  }
  /** The number of the root record that it goes by: the one that it has opened with, or its own last one. */
  get record(): number {
    return this.disk.volume.root.words[R.GENERATION]!
  }
  /** The number of the last commit. */
  get group(): number {
    return this.disk.log.group
  }
  /** Whether everything that changed has been taken by a commit. */
  get isTaken(): boolean {
    const { w } = this
    return [Head.DIRTY_INODES, Head.DIRTY_DENTRIES, Head.DIRTY_PAGES].every((at) => w[at] === END)
  }
  /** Do what is due for the tree on disk. */
  rest(): void {
    while (this.disk.step());
  }
  /** An earlier mount has freed some of the old folder, and not all of it. */
  get goesOnFreeing(): boolean {
    const { index } = this.disk
    const inodes = index.orphans().map((file) => readInode(index.tree, file)!)
    const folders = inodes.filter((inode) => inode[Saved.MODE]! >>> TYPE_SHIFT === FileType.DIR)
    const left = folders.reduce((names, inode) => names + inode[Saved.COUNT]!, 0)
    return left > 0 && left !== oldFiles / OLD_FOLDER
  }

  /** It sleeps with its file open. Otherwise a program has to wait until it comes round to an answer. */
  private get canAnswer(): boolean {
    return !this.isBusy && !this.isAway && !this.file.isLost
  }
  save(): number | undefined {
    if (!this.canAnswer) return undefined
    const want = this.w[Head.SYNC_WANT]!
    this.disk.save()
    return this.file.isLost ? undefined : this.disk.answer(want)
  }
  serve(): boolean {
    if (!this.canAnswer) return false
    try {
      this.disk.serveLoads()
      return true
    } catch (error) {
      if (error instanceof HandleLost) return false
      throw error
    }
  }

  /** The disk Worker's whole life. `sleep` runs the program's calls. */
  run({ sleep, pause, takeLock }: DiskWaits): Promise<never> {
    this.isBusy = true
    onUnlocked = () => {
      if (this.isBusy) pause()
    }
    const { w, disk, file } = this
    return runDisk({
      w,
      at: this.tables.at,
      owner: DISK,
      disk,
      file,
      sleep: (wake, limitMs) => {
        // Somebody has woken it in the meantime.
        if (Atomics.load(w, Head.DISK_WAKE) !== wake) return
        this.isBusy = false
        sleep(wake, limitMs)
        this.isBusy = true
      },
      takeLock,
      giveLockBack: () => Promise.resolve(),
    })
  }
}
