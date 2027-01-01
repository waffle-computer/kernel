/** A volume whose disk Worker is in the same thread, with more in it than one part of that Worker's stage can take. */
import { Open } from "../../../kernel/abi/wire.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { AwayInRust } from "../../../kernel/core/disk/away.ts"
import { DiskCore, inRust, type Listed } from "../../../kernel/core/disk/disk.ts"
import type { NameLimits } from "../../../kernel/core/disk/limits.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import type { MakeHelpers } from "../../../store/disk/helpers.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { Hand } from "../../../../../lab/combined/core/cases.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import { DIRECT_PAGES, Head, InodeField, PAGE_WORDS } from "../../../kernel/tables/store.ts"
import type { KernelLayout } from "../../../kernel/tables/memory.ts"
import { LockTaken } from "../../../kernel/tables/lock.ts"
import { StillWaits } from "../still-waits.ts"
import { type Tables, tablesOf } from "../compared-tables.ts"
import { LONG, newProgramMemory, newWorkerWith, OTHER, worldOn } from "../world.ts"
import { foundIn, linesOf, MEMORY_PAGES } from "./beside-disk.ts"
import { Core } from "./builds.ts"
import type { Findings } from "./findings.ts"
import { fillAt, link, mkdir, rename, resize, setTimes, symlink, unlink } from "./programs.ts"
import { diskCore, diskWorker } from "./version.ts"

/** Together the texts of the links need three parts and more. */
export const LINKS = 80
const TARGET = `/${LONG}`.repeat(65)
export const FILES = 600
const ROWS = 6_000
const PAGES = 256
/** So many links are changed between two parts: more than one part can take. */
const TOUCHED = 25
const NOT_FOLLOWED = 0
export const PAGE = 4096
export const CREATE = { flags: Open.CREAT, write: true } as const

/** It lets somebody else have a turn after each part of a save, and of names that come. */
export class Interrupted extends DiskCore {
  parts = 0
  /** Whether the lock is still this Worker's when a part is done. */
  readonly kept: boolean[] = []
  between: ((parts: number) => void) | undefined
  /** After the last part of a save. */
  after: (() => void) | undefined
  /** The pages that the last save had to write. */
  written: readonly number[] = []
  constructor(private readonly own: RustCore) {
    super(own)
  }
  override takePart(before: number, names: Listed): ReturnType<DiskCore["takePart"]> {
    const part = super.takePart(before, names)
    this.parts++
    const isKept = this.own.around.mutex.holder === this.own.worker + 1
    this.kept.push(isKept)
    if (part.isLast) this.after?.()
    else if (!isKept) this.between?.(this.parts)
    return part
  }
  override frozen(): ReturnType<DiskCore["frozen"]> {
    const copies = super.frozen()
    this.written = copies.map(({ page }) => page)
    return copies
  }
  override putNames(directory: number, count: number): number {
    const errno = super.putNames(directory, count)
    this.parts++
    // The rows of the files are on the stage until the next call.
    const said = this.stage.slice(0, count)
    this.between?.(this.parts)
    this.stage.set(said)
    return errno
  }
}

/** A volume whose disk Worker is in the same thread. */
export class Volume {
  readonly h: Hand
  readonly file = new MemoryFile()
  readonly disk: SharedDisk
  readonly core: Interrupted
  /** Gives directories a table of the names that are only on the disk. */
  readonly away: AwayInRust
  readonly at: KernelLayout
  /** Runs at each step of the disk Worker in the tables, and the other one at each step of the bystander. */
  private onStep: (() => void) | undefined
  private onLook: (() => void) | undefined
  private someone: Hand | undefined
  /** `limits` says how much is done in one hold of the lock. */
  constructor(rows = ROWS, pages = PAGES, limits?: Partial<NameLimits>) {
    const made: { disk: SharedDisk; core: Interrupted; away: AwayInRust }[] = []
    const open = (memory: SharedArrayBuffer, at: KernelLayout): void => {
      let core: Interrupted | undefined
      const { side } = diskWorker(memory, at, (owner) => {
        core = new Interrupted(diskCore(owner, () => this.onStep?.()))
        return core
      })
      if (!core) throw new Error("the interrupted volume needs a Rust disk")
      const ours = core
      let away: AwayInRust | undefined
      const make: MakeHelpers = (given) => {
        const helpers = inRust(ours, limits)(given)
        away = new AwayInRust(ours, given, helpers.cache)
        return helpers
      }
      const disk = openVolume(memory, at, this.file, MEMORY_PAGES, undefined, make)
      disk.onAnswered = side.answered
      made.push({ disk, core, away: away! })
    }
    const world = worldOn(open, { pages, rows })
    const { disk, core, away } = made[0]!
    this.disk = disk
    this.core = core
    this.away = away
    this.at = world.at
    this.h = new Hand(false).with(world).as(0)
  }
  get tables(): Tables {
    return tablesOf(this.h.world)
  }
  /** The disk Worker works, and at each of its steps somebody looks, who has looked before too. Needs the checked build. */
  whileOthersLook<T>(look: (h: Hand) => void, work: () => T): T {
    const { bystander } = this
    look(bystander)
    this.onStep = () => look(bystander)
    try {
      return work()
    } finally {
      this.onStep = undefined
    }
  }
  /**
   * Somebody looks, and at this step of that, or the next one without a lock, the disk Worker works. False when it was over before.
   * Needs the build that tells its loads.
   */
  workAt(step: number, look: (h: Hand) => void, work: () => void): boolean {
    const { words, at } = this.h.world
    let left = step
    let isDone = false
    this.onLook = () => {
      if (left-- > 0 || isDone || words[at.base + Head.LOCK] !== 0) return
      isDone = true
      work()
    }
    try {
      look(this.bystander)
    } finally {
      this.onLook = undefined
    }
    return isDone
  }
  /** Somebody in another Worker. */
  private get bystander(): Hand {
    const { kernel, tasks } = this.h.world
    const step = (): void => this.onLook?.()
    this.someone ??= new Hand(false)
      .with(newWorkerWith(newProgramMemory(), kernel.memory, this.at, OTHER, tasks, step))
      .as(0)
    return this.someone
  }
  /** Many links with long texts, and files of which some are open, gone, shared or cut. */
  fill(): this {
    const { h } = this
    mkdir(h, "/many")
    mkdir(h, "/links")
    for (let i = 0; i < LINKS; i++) symlink(h, TARGET, `/links/${i}`)
    for (let i = 0; i < FILES; i++) this.makeFile(i)
    return this
  }
  /** All links once more, new files, and some that are gone. */
  changeAll(): void {
    for (let time = 0; time * TOUCHED < LINKS; time++) this.touch(time)
    for (let i = 1; i < FILES; i += 3) unlink(this.h, `/many/f${i}`)
    for (let i = FILES; i < FILES + FILES / 2; i++) this.makeFile(i)
  }
  private makeFile(i: number): void {
    const { h } = this
    const path = `/many/${i % 3 === 0 ? LONG : "f"}${i}`
    const fd = h.open(path, CREATE)
    if (fd < 0) throw new Error(`${path}: ${fd}`)
    if (i % 5 === 0) fillAt(h, fd, 0, 2 * PAGE)
    if (i % 10 === 0) resize(h, fd, PAGE)
    if (i % 7 === 0) link(h, path, `/many/second${i}`)
    if (i % 11 === 0) unlink(h, path)
    h.world.five.close(fd)
  }
  /** Each of these has to be written down once more, with its whole text, and has another name than before. */
  touch(time: number): void {
    const { h } = this
    for (let i = 0; i < TOUCHED; i++) {
      const link = (time * TOUCHED + i) % LINKS
      const [from, to] = [`/links/${link}`, `/links/moved${link}`]
      setTimes(h, from, undefined, NOT_FOLLOWED)
      rename(h, from, to)
      rename(h, to, from)
    }
  }
}

/** The pages of a file that are in memory, in their order in the file. Those of its map are not among them. */
export function pagesOf({ h }: Pick<Volume, "h">, path: string): number[] {
  const { store, at } = h.world
  const row = at.inode + h.world.rowOf(path) * InodeField.WORDS
  const direct = store.subarray(row + InodeField.DIRECT, row + InodeField.DIRECT + DIRECT_PAGES)
  const map = store[row + InodeField.INDIRECT]!
  const names = at.page + map * PAGE_WORDS
  const mapped = map > 0 ? store.subarray(names, names + PAGE_WORDS) : []
  return Array.from(direct)
    .concat(Array.from(mapped))
    .filter((page) => page > 0)
}

/** The build that a page gets tells no steps, and only one build tells its loads too. */
export const isLeftOutIn =
  (chosen: Core) =>
  (name: string): boolean =>
    (name.includes("at any step") && chosen === Core.RUST) ||
    (name.includes("in the middle of") && chosen !== Core.LOADS)
/** What a call says that waits for nobody. `undefined` when it would have to, for the lock or for the disk. */
export function atOnce<T>({ world: { kernel, files } }: Hand, call: () => T): T | undefined {
  const locks = [kernel.mutex, files.lock]
  for (const lock of locks) lock.mayPark = false
  try {
    return call()
  } catch (error) {
    if (error instanceof LockTaken || error instanceof StillWaits) return undefined
    throw error
  } finally {
    for (const lock of locks) lock.mayPark = true
  }
}
export const lines = (all: readonly string[]): string => all.slice(0, 3).join("; ")
export const differ = (some: readonly string[], others: readonly string[]): string => {
  const known = new Set(others)
  return lines(some.filter((one) => !known.has(one)).map((one) => one.slice(0, 200)))
}
/** Whoever opens the volume anew finds what is there now. */
export function isSaved(f: Findings, { h, file, disk }: Volume): void {
  const live = linesOf(h.world.files, disk)
  const crashed = file.crashed(() => false)
  const saved = foundIn(crashed, h.world)
  f.equal("not saved", differ(live, saved), "")
  f.equal("only saved", differ(saved, live), "")
  f.equal("the tree", lines(disk.index.problems()), "")
}
