/**
 * Random programs that work with files beside a disk, for `together.ts`. The disk saves, lets pages leave memory and gets full,
 * also in the middle of what programs do. After a save, whoever opens the volume anew has to find all files as they are. Only in
 * Bun, where programs and a disk can share a thread.
 */
import { FileType, newStat, OpenFlag, ROOT_INO } from "../../../kernel/core-ts/files/src/store.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import {
  DISK_OWNER,
  G,
  Head,
  InodeField,
  Kernel,
  type KernelLayout,
  layoutOf,
  LoadField,
  LoadState,
  PageField,
  SharedStore,
} from "../core.ts"
import type { Tables } from "../compared-tables.ts"
import type { Dice } from "./dice.ts"
import { FILES } from "./together-files.ts"
import type { Neighbour, Side, Step, Subject } from "./together.ts"

/** So many pages the files in memory may have together. */
const MEMORY_PAGES = 64
/** What differs is told, but not all of it. */
const MOST_TOLD = 3
/** How long the disk took. */
const TIMES = [
  Head.LOCK_US,
  Head.WRITE_US,
  Head.FLUSH_US,
  Head.LOCK_MAX_US,
  Head.FLUSH_MAX_US,
  Head.CHECKPOINT_US,
] as const

/** All files with their bytes, one in each line. What is only on the disk comes from there. */
function linesOf(store: SharedStore, disk: SharedDisk): string[] {
  store.actFor(0, 0)
  const lines: string[] = []
  const contentOf = (path: string, size: number): string => {
    const handle = store.open(ROOT_INO, path, OpenFlag.READ, 0)
    if (handle < 0) return `open ${handle}`
    const bytes = new Uint8Array(size)
    let done = 0
    while (done < size) {
      let count = store.read(handle, bytes.subarray(done), done)
      if (count < 0) {
        disk.serveLoads()
        count = store.read(handle, bytes.subarray(done), done)
      }
      if (count <= 0) break
      done += count
    }
    store.close(handle)
    return `${done} ${Bun.hash(bytes)}`
  }
  const namesIn = (path: string): string[] => {
    const names: string[] = []
    const handle = store.open(ROOT_INO, path, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
    store.readdir(handle, 2, (name) => names.push(name) > 0)
    store.close(handle)
    return names.toSorted()
  }
  const look = (path: string): void => {
    const stat = newStat()
    const errno = store.stat(ROOT_INO, path, false, stat)
    // Another store may have the file in another row.
    const same = { ...stat, row: 0, source: 0, times: Array.from(stat.times) }
    const about = `${path} ${errno} ${JSON.stringify(same)}`
    if (stat.type === FileType.FILE && stat.aux === 0)
      return void lines.push(`${about} ${contentOf(path, stat.size)}`)
    if (stat.type === FileType.LINK)
      return void lines.push(`${about} ${store.readlink(ROOT_INO, path)}`)
    lines.push(about)
    if (stat.type !== FileType.DIR) return
    for (const name of namesIn(path)) look(`${path === "/" ? "" : path}/${name}`)
  }
  look("/")
  return lines
}
/** What a new page finds in the volume of `file`. */
function foundIn(file: MemoryFile): string[] {
  const at = layoutOf({ inodes: 4096, dentries: 8192, handles: 32, pages: 1024 })
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK_OWNER + 1, file)
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return linesOf(store, disk)
}

/** What the disks of both systems have done. A test in which one of these never happens is none. */
export const done = { saves: 0, "calls in a save": 0, "pages let go": 0, "times full": 0 }

class Disk implements Neighbour {
  private readonly file = new MemoryFile()
  private readonly disk: SharedDisk
  /** Runs before the write to the file with this number. */
  private inTheMiddle: { left: number; readonly act: () => void } | undefined
  constructor(
    private readonly side: Side,
    memory: SharedArrayBuffer,
    private readonly at: KernelLayout,
  ) {
    const { file } = this
    const write = file.write.bind(file)
    file.write = (from, to) => {
      const middle = this.inTheMiddle
      if (middle && middle.left-- === 0) {
        this.inTheMiddle = undefined
        middle.act()
      }
      return write(from, to)
    }
    this.disk = openVolume(memory, at, DISK_OWNER + 1, file, MEMORY_PAGES)
    const kernel = new Kernel(memory, at, DISK_OWNER)
    kernel.onWake = (slot) => void side.woken.add(slot)
    this.disk.onAnswered = () => kernel.wakeDiskWaiters()
    this.disk.lock.onDropped = kernel.mutex.onDropped
  }
  readonly serve = (): void => void this.disk.serveLoads()
  /** Somebody waits for a save. */
  private get isAsked(): boolean {
    const { store } = this.side.tables
    return store[Head.SYNC_WANT] !== store[Head.SYNC_DONE]
  }
  /** Those that wait for a disk that has nothing to do. Nobody will ever wake them. */
  readonly forgotten = (): number[] => {
    if (this.isAsked) return []
    const { store, kernel } = this.side.tables
    return Array.from(this.side.waiting.keys()).filter((slot) => {
      const load = Head.LOADS + (FIRST_PROCESS_LOAD + slot) * LoadField.WORDS
      const waits = kernel[G.DiskWait + (slot >>> 5)]! & (1 << (slot % 32))
      return waits !== 0 && store[load + LoadField.STATE] !== LoadState.ASKED
    })
  }
  readonly clear = ({ store, at }: Tables): void => {
    for (const word of TIMES) store[word] = 0
    // It is a number of changes too, and only says whether there was one since.
    store[Head.FULL_AT] = Number(store[Head.FULL_AT] === this.side.tables.store[Head.CHANGES])
    // TypeScript notes of a directory that is gone that its pages are cut off, and a directory has none.
    for (let row = 1; row < at.inodes; row++) {
      const inode = at.inode + row * InodeField.WORDS
      if (store[inode + InodeField.MODE] === 0) store[inode + InodeField.CUT] = 0
    }
    // Rust has read a part when it waits for the rest.
    this.forgetUses(store)
  }
  /** Which pages were read says only who may stay longer. */
  private forgetUses(store: Int32Array): void {
    for (let page = 0; page < this.at.pages; page++)
      store[this.at.pageTable + page * PageField.WORDS + PageField.USED] = 0
  }
  save(): number {
    done.saves++
    const said = this.disk.commit()
    if (said === 0) this.compareSaved()
    return said
  }
  /** Programs call in the middle of a save, which may also be one that others don't wait for. */
  async saveWhile(
    calls: readonly (readonly [slot: number, Step])[],
    left: number,
    isPutDown: boolean,
  ): Promise<number> {
    const { side, disk } = this
    const made: Promise<unknown>[] = []
    const act = (): void => {
      for (const [slot, step] of calls) {
        done["calls in a save"]++
        if (side.runners.has(slot)) made.push(Promise.resolve(step.run(side)))
      }
    }
    this.inTheMiddle = { left, act }
    let said = 0
    // The disk Worker puts something down only when nobody waits for a save.
    if (isPutDown && !this.isAsked) disk.putDown()
    else said = disk.commit()
    this.inTheMiddle = undefined
    // It looks again before it sleeps.
    if (this.isAsked) disk.commit()
    await Promise.all(made)
    return said
  }
  /** Pages leave memory, chosen by a number. */
  letGo(which: number): number {
    const { cache } = this.disk as unknown as { cache: { evict(page: number): void } }
    const { store } = this.side.tables
    const before = this.disk.evicted
    this.forgetUses(store)
    // The first time takes away the second chance.
    for (let time = 0; time < 2; time++)
      this.disk.locked(() => {
        for (let page = 1; page < store[Head.PAGE_HIGH]!; page++)
          if (which === 0 || (page * 7 + which) % 3 !== 0) cache.evict(page)
      })
    const count = this.disk.evicted - before
    done["pages let go"] += count
    return count
  }
  turnFull(): void {
    done["times full"]++
    this.file.isDiskFull = !this.file.isDiskFull
  }
  get isFull(): boolean {
    return this.file.isDiskFull
  }
  private compareSaved(): void {
    const { files } = this.side.workers[0]!
    const { loader } = files
    // Nobody waits here.
    files.loader = this.disk.loader
    const live = linesOf(files, this.disk)
    files.loader = loader
    const saved = foundIn(this.file.crashed(() => false))
    const without = (lines: readonly string[], others: readonly string[]): string[] => {
      const known = new Set(others)
      return lines.filter((line) => !known.has(line)).slice(0, MOST_TOLD)
    }
    this.side.wrong.push(
      ...without(live, saved).map((line) => `not saved: ${line}`),
      ...without(saved, live).map((line) => `only saved: ${line}`),
    )
  }
}

const disks = new WeakMap<Side, Disk>()
const diskOf = (side: Side): Disk => disks.get(side)!

function saveWhile(dice: Dice, side: Side, free: readonly number[], index: number): Step {
  const start = dice.below(free.length)
  const callers = free
    .slice(start)
    .concat(free.slice(0, start))
    .slice(0, 1 + dice.below(5))
  const calls = callers.map((slot, i) => [slot, FILES.choose(dice, side, slot, index + i)] as const)
  const left = dice.below(3)
  const isPutDown = dice.rarely(3)
  const texts = calls.map(([slot, { text }]) => `${slot} ${text}`)
  return {
    text: `save${isPutDown ? " a part" : ""}, and before write ${left} ${texts.join("; ")}`,
    run: (at) => diskOf(at).saveWhile(calls, left, isPutDown),
  }
}
function between(dice: Dice, side: Side, free: readonly number[], index: number): Step | undefined {
  if (dice.rarely(30)) return { text: "save", run: (at) => diskOf(at).save() }
  if (free.length > 0 && dice.rarely(25)) return saveWhile(dice, side, free, index)
  if (dice.rarely(40)) {
    const which = dice.below(4)
    return { text: `let pages go, ${which}`, run: (at) => diskOf(at).letGo(which) }
  }
  if (!dice.rarely(diskOf(side).isFull ? 12 : 200)) return undefined
  return { text: "the disk gets full, or has room again", run: (at) => diskOf(at).turnFull() }
}

export const BESIDE_DISK: Subject = {
  // What is in another volume in memory isn't saved.
  habitsOf: (seed) => ({
    hasThreads: seed % 2 === 1,
    hasHandlers: false,
    watches: false,
    talks: false,
    isDurable: true,
  }),
  choose: FILES.choose,
  move: (side, memory, at) => {
    const disk = new Disk(side, memory, at)
    disks.set(side, disk)
    return disk
  },
  between,
}
