/**
 * Random programs that work with files beside a disk, for `together.ts`. The disk saves, lets pages leave memory and gets full,
 * also in the middle of what programs do. After a save, whoever opens the volume anew has to find all files as they are. Only in
 * Bun, where programs and a disk can share a thread.
 */
import { DISK as recorded } from "./answers/together.ts"
import { FileType, newStat, OpenFlag, ROOT_INO } from "../../../kernel/core-ts/files/src/store.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import { FIRST_PROCESS_LOAD } from "../../../kernel/core-ts/combined/kernel/memory.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import {
  AskField,
  DentryField,
  INLINE_NAME_WORDS,
  NAME_LENGTH,
  OVERFLOW_WORDS,
  OverflowField,
} from "../../../kernel/core-ts/files/src/shared/layout.ts"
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
  ON_DISK,
  PAGE_WORDS,
  PageField,
  PageState,
  SharedStore,
} from "../core.ts"
import { freeNames, IDLE_INODE, IDLE_NAME, type Tables, unusedPages } from "../compared-tables.ts"
import { answering, type DiskSide } from "../world.ts"
import type { Dice } from "./dice.ts"
import { FILES } from "./together-files.ts"
import type { Neighbour, Side, Step, Subject } from "./together.ts"

/** So many pages the files in memory may have together. */
export const MEMORY_PAGES = 64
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
export function linesOf(store: SharedStore, disk: SharedDisk): string[] {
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
export function foundIn(file: MemoryFile): string[] {
  const at = layoutOf({ inodes: 4096, dentries: 8192, handles: 32, pages: 1024 })
  const memory = new SharedArrayBuffer(at.bytes)
  const disk = openVolume(memory, at, DISK_OWNER + 1, file)
  const store = new SharedStore(memory, at, 1)
  store.onSync = () => disk.commit()
  store.loader = disk.loader
  return linesOf(store, disk)
}

/** Which pages were read says only who may stay longer. */
function forgetUses(store: Int32Array, { pages, pageTable }: KernelLayout): void {
  for (let page = 0; page < pages; page++)
    store[pageTable + page * PageField.WORDS + PageField.USED] = 0
}
/** A page of a file that is on no list still says which one followed it on the last, and each core has another list in a save. */
function forgetChain(tables: Tables): void {
  const { store, at } = tables
  const unused = unusedPages(tables)
  for (let page = 1; page < at.pages; page++) {
    const row = at.pageTable + page * PageField.WORDS
    const isListed = (store[row + PageField.STATE]! & (PageState.DIRTY | PageState.HELD)) !== 0
    if (!isListed && !unused.has(at.page + page * PAGE_WORDS)) store[row + PageField.NEXT] = 0
  }
}
/** What was in the rows of names and files that have left memory. Whoever gets one of these fills the words first. */
function forgetFree(tables: Tables): void {
  const { store, at } = tables
  for (const name of freeNames(tables)) for (const word of IDLE_NAME) store[name + word] = 0
  for (let row = store[Head.INODE_FREE]!; row !== 0;) {
    const inode = at.inode + row * InodeField.WORDS
    for (const word of IDLE_INODE) store[inode + word] = 0
    row = store[inode + InodeField.DIRTY]!
  }
}
const wordsFor = (bytes: number): number => Math.ceil(bytes / Int32Array.BYTES_PER_ELEMENT)
/** Behind the end of a name, or of what a link says, a row still has what was in it before. */
function forgetTails({ store, at }: Tables): void {
  const cut = (first: number, words: number): void => {
    let left = words
    for (let piece = first; piece !== 0; left -= OVERFLOW_WORDS) {
      const row = at.dentry + piece * DentryField.WORDS
      const end = row + OverflowField.NAME + Math.min(left, OVERFLOW_WORDS)
      store.fill(0, end, row + DentryField.WORDS)
      piece = store[row + OverflowField.NEXT]!
    }
  }
  for (let name = 1; name < store[Head.DENTRY_HIGH]!; name++) {
    const row = at.dentry + name * DentryField.WORDS
    if (store[row + DentryField.PARENT] === 0) continue
    const words = wordsFor(store[row + DentryField.LENGTH]! & NAME_LENGTH)
    if (words > INLINE_NAME_WORDS) cut(store[row + DentryField.NAME]!, words)
    const end = row + DentryField.NAME + (words > INLINE_NAME_WORDS ? 1 : words)
    store.fill(0, end, row + DentryField.WORDS)
  }
  const size = new Float64Array(1)
  for (let inode = 1; inode < store[Head.INODE_HIGH]!; inode++) {
    const row = at.inode + inode * InodeField.WORDS
    if (store[row + InodeField.MODE]! >>> 16 !== FileType.LINK) continue
    const from = row + InodeField.SIZE
    new Int32Array(size.buffer).set(store.subarray(from, from + 2))
    cut(store[row + InodeField.DIRECT]!, wordsFor(size[0]!))
  }
}
/** What a disk Worker may leave in the tables in one way or another. */
export function clearSaved(tables: Tables): void {
  const { store, at } = tables
  // Nothing that was cut off can come back to a free row, or to a file that was never saved. What the word says there is left from
  // the file before: TypeScript clears it when a name leaves memory, and notes it for a directory that is gone.
  for (let row = 1; row < at.inodes; row++) {
    const inode = at.inode + row * InodeField.WORDS
    const isSaved = (store[inode + InodeField.FILE]! & ON_DISK) !== 0
    if (store[inode + InodeField.MODE] === 0 || !isSaved) store[inode + InodeField.CUT] = 0
  }
  // Rust has read a part when it waits for the rest.
  forgetUses(store, at)
  forgetChain(tables)
  forgetFree(tables)
  forgetTails(tables)
}

/** What the disks of both systems have done. A test in which one of these never happens is none. */
export const done = {
  saves: 0,
  "calls in a save": 0,
  "pages let go": 0,
  "pages put aside": 0,
  "pages back from aside": 0,
  "directories let go": 0,
  "times full": 0,
}

class Disk implements Neighbour {
  private readonly file = new MemoryFile()
  private readonly disk: SharedDisk
  private readonly letPageGo: DiskSide["letGo"]
  private readonly namesGo: DiskSide["namesGo"]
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
    const kernel = new Kernel(memory, at, DISK_OWNER)
    const { make, answered, letGo, namesGo } = answering.disk(kernel)
    this.letPageGo = letGo
    this.namesGo = namesGo
    this.disk = openVolume(memory, at, DISK_OWNER + 1, file, MEMORY_PAGES, undefined, make)
    kernel.onWake = (slot) => void side.woken.add(slot)
    this.disk.onAnswered = answered
    this.disk.lock.onDropped = kernel.mutex.onDropped
  }
  readonly serve = (): void => {
    this.bringing(() => this.disk.serveLoads())
  }
  /** Counts the pages that come back out of this Worker's own memory while this runs. */
  private bringing<T>(work: () => T): T {
    const { places } = this.disk.memory
    const { used } = places
    const answer = work()
    done["pages back from aside"] += used - places.used
    return answer
  }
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
  readonly clear = (tables: Tables): void => {
    const { store, at } = tables
    for (const word of TIMES) store[word] = 0
    // The tree has the same in it, but where its nodes are divided depends on the order in which that came. And what it may still
    // need counts here.
    store[Head.DISK_AVAILABLE] = 0
    // It is a number of changes too, and only says whether there was one since.
    store[Head.FULL_AT] = Number(store[Head.FULL_AT] === this.side.tables.store[Head.CHANGES])
    clearSaved(tables)
    // What the disk has answered was for a call that is over by now, whether that has taken the answer or not.
    for (let row = Head.LOADS; row < at.undo; row += LoadField.WORDS)
      if (store[row + LoadField.STATE] !== LoadState.ASKED) store.fill(0, row, row + AskField.STATE)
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
    // On a full disk a call may wait for the next save, and one that waits for names first would come too late for this one.
    if (this.isFull && side.habits.namesAreAway) this.bringNames()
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
    const { store } = this.side.tables
    const before = this.disk.evicted
    const { memory } = this.disk
    const { used } = memory.places
    forgetUses(store, this.at)
    // The first time takes away the second chance.
    for (let time = 0; time < 2; time++)
      for (let page = 1; page < store[Head.PAGE_HIGH]!; page++)
        if (which === 0 || (page * 7 + which) % 3 !== 0) this.letPageGo(this.disk, page)
    const count = this.disk.evicted - before
    done["pages let go"] += count
    done["pages put aside"] += memory.places.used - used
    // It also finds the places that no file names any more, when there are enough of them.
    memory.step()
    return this.side.habits.namesAreAway ? 0 : count
  }
  /** Names that are saved leave memory, with their files. They come back in the next step, or when a program asks. */
  letNamesGo(): number {
    const { namesAreAway } = this.side.habits
    const before = this.disk.names.evicted
    this.namesGo(this.disk)
    const count = this.disk.names.evicted - before
    done["directories let go"] += count
    this.isAway = !namesAreAway && count > 0
    return namesAreAway ? 0 : count
  }
  isAway = false
  bringNames(): void {
    this.isAway = false
    const { store } = this.side.tables
    const next = (): number | undefined =>
      this.directories().find(
        (row) => store[row * InodeField.WORDS + this.at.inode + InodeField.ABSENT] !== 0,
      )
    for (let row = next(); row !== undefined; row = next())
      if (this.disk.loader.names(row) !== 0) return
  }
  private directories(): number[] {
    const { store } = this.side.tables
    const rows = Array.from({ length: store[Head.INODE_HIGH]! }, (_, row) => row)
    return rows.filter(
      (row) =>
        store[this.at.inode + row * InodeField.WORDS + InodeField.MODE]! >>> 16 === FileType.DIR,
    )
  }
  turnFull(): void {
    done["times full"]++
    this.file.isDiskFull = !this.file.isDiskFull
  }
  get isFull(): boolean {
    return this.file.isDiskFull
  }
  /** Without what is in a volume in memory, and without the directory that it covers. */
  private savedOnes(lines: readonly string[]): readonly string[] {
    const { volume } = this.side.habits
    if (!volume) return lines
    return lines.filter(
      (line) => !line.startsWith(`${volume.at} `) && !line.startsWith(`${volume.at}/`),
    )
  }
  private compareSaved(): void {
    const { files } = this.side.workers[0]!
    const { loader } = files
    // Nobody waits here.
    files.loader = this.disk.loader
    const live = this.savedOnes(this.bringing(() => linesOf(files, this.disk)))
    files.loader = loader
    const saved = this.savedOnes(foundIn(this.file.crashed(() => false)))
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
  if (diskOf(side).isAway) return { text: "bring names back", run: (at) => diskOf(at).bringNames() }
  if (dice.rarely(60)) return { text: "let names go", run: (at) => diskOf(at).letNamesGo() }
  if (!dice.rarely(diskOf(side).isFull ? 12 : 200)) return undefined
  return { text: "the disk gets full, or has room again", run: (at) => diskOf(at).turnFull() }
}

export const BESIDE_DISK: Subject = {
  recorded,
  habitsOf: (seed) => ({
    hasThreads: seed % 2 === 1,
    hasHandlers: false,
    watches: false,
    talks: false,
    isDurable: true,
    namesAreAway: seed % 4 > 1,
    // The pages of its files leave the cache too, and only the disk Worker has their bytes then.
    ...(seed % 3 === 0 ? { volume: { at: "/open/d", pages: MEMORY_PAGES, mode: 0o777 } } : {}),
  }),
  choose: FILES.choose,
  move: (side, memory, at) => {
    const disk = new Disk(side, memory, at)
    disks.set(side, disk)
    return disk
  },
  between,
}
