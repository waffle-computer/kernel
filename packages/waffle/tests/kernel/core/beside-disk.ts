/**
 * Random programs that work with files beside a disk, for `together.ts`. The disk saves, lets pages leave memory and gets full,
 * also in the middle of what programs do. After a save, whoever opens the volume anew has to find all files as they are. Only in
 * Bun, where programs and a disk can share a thread.
 */
import { DISK as recorded } from "./answers/together.ts"
import { FileType, newStat, OpenFlag, ROOT_INO, type Stat } from "../../../kernel/tables/files.ts"
import type { SharedDisk } from "../../../store/disk/disk.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import {
  FIRST_PROCESS_LOAD,
  type KernelLayout,
  kernelLayout,
} from "../../../kernel/tables/memory.ts"
import { MemoryFile } from "../../store/memory-file.ts"
import {
  AskField,
  DentryField,
  HandleField,
  INLINE_NAME_WORDS,
  NAME_LENGTH,
  OVERFLOW_WORDS,
  OverflowField,
  Head,
  InodeField,
  LoadField,
  LoadState,
  ON_DISK,
  PAGE,
  PAGE_WORDS,
  PageField,
  PageState,
  PERMISSIONS,
} from "../../../kernel/tables/store.ts"
import { DISK_OWNER, G, NONE } from "../../../kernel/tables/layout.ts"
import { BLOCK } from "../../../kernel/abi/calls.ts"
import type { RustCore } from "../../../kernel/core/core.ts"
import { AS_ITSELF, PAGE_ITSELF } from "../../../kernel/core/page.ts"
import type { PageFilesInRust } from "../../../kernel/core/page-files-in-rust.ts"
import { pageAt } from "../audit/map.ts"
import { diskSide } from "../disk-side.ts"
import { freeNames, IDLE_INODE, IDLE_NAME, type Tables, unusedPages } from "../compared-tables.ts"
import { type DiskSide, diskWorker, newWorker, tablesFor, WORKER, type World } from "../world.ts"
import { CheckedCore } from "./checked.ts"
import type { Dice } from "./dice.ts"
import { FileRows } from "./file-rows.ts"
import { OwnPage } from "./own-page.ts"
import { MAX_FILES } from "./row-layout.ts"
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

/** The tables of whichever Worker looks at the live volume. */
type LiveTables = ConstructorParameters<typeof FileRows>[0]

/** One line for each file. Another system may have it in another row. */
function lineOf(path: string, stat: Stat, says = ""): string {
  const same = {
    ...stat,
    mode: stat.mode & PERMISSIONS,
    // What a FIFO has there is about those who have it open now.
    aux: stat.type === FileType.FIFO ? 0 : stat.aux,
    row: 0,
    source: 0,
    times: Array.from(stat.times),
  }
  return `${path} ${JSON.stringify(same)}${says}`
}
const contentsOf = (bytes: Uint8Array): string => ` ${bytes.length} ${Bun.hash(bytes)}`
const below = (path: string, name: string): string => `${path === "/" ? "" : path}/${name}`
const hasContents = ({ type, aux }: Stat): boolean => type === FileType.FILE && aux === 0

/**
 * The files as the rows of the tables have them, without a call of any program. Only what is on the disk alone needs a call, and that
 * is one of the disk Worker. So this says what a volume that is opened anew has to have, whatever the core reads there.
 */
class LiveFiles {
  readonly lines: string[] = []
  /** How the last file or directory that was read is opened, see `leaveClosed`. */
  opened: number = OpenFlag.READ
  private readonly rows: FileRows
  constructor(
    private readonly tables: LiveTables,
    private readonly disk: SharedDisk,
  ) {
    this.rows = new FileRows(tables)
  }
  look(path: string, row: number): void {
    const stat = newStat()
    this.rows.fill(row, stat)
    this.lines.push(lineOf(path, stat, this.says(path, stat)))
    if (stat.type !== FileType.DIR) return
    this.opened = OpenFlag.READ | OpenFlag.DIRECTORY
    const { names } = this.disk
    const listed = this.namesIn(path, row)
    const before = names.evicted
    for (const [name, child] of listed) {
      const next = below(path, name)
      // What came since may have taken the place of these names, and then they come back in other rows.
      this.look(next, names.evicted === before ? child : this.rowAt(next))
    }
  }
  private says(path: string, stat: Stat): string {
    if (stat.type === FileType.LINK) return ` ${this.rows.linkText(stat.row)}`
    if (!hasContents(stat)) return ""
    this.opened = OpenFlag.READ
    return contentsOf(this.bytesOf(path, stat))
  }
  private bytesOf(path: string, { row, size }: Stat): Uint8Array {
    const { w, at } = this.tables
    const bytes = new Uint8Array(size)
    const pages = Math.ceil(size / PAGE)
    for (let index = 0; index < pages; index++) {
      const page = this.pageOf(path, row, index, pages)
      if (page === 0) continue
      const from = w.byteOffset + (at.page + page * PAGE_WORDS) * Int32Array.BYTES_PER_ELEMENT
      const length = Math.min(PAGE, size - index * PAGE)
      bytes.set(new Uint8Array(w.buffer, from, length), index * PAGE)
    }
    return bytes
  }
  /** Where this page is in memory. 0 is one that was never written. */
  private pageOf(path: string, row: number, index: number, pages: number): number {
    const inode = this.tables.at.inode + row * InodeField.WORDS
    const here = pageAt(this.tables, inode, index)
    if (here !== undefined && here >= 0) return here
    brought(`page ${index} of ${path}`, this.disk.loader.load(row, index, pages - index))
    const page = pageAt(this.tables, inode, index)
    if (page === undefined || page < 0) throw new Error(`page ${index} of ${path} stays away`)
    return page
  }
  private namesIn(path: string, row: number): (readonly [name: string, row: number])[] {
    const { rows, tables } = this
    if (rows.inode(row, InodeField.ABSENT) !== 0)
      brought(`the names of ${path}`, this.disk.loader.names(row))
    if (rows.inode(row, InodeField.ABSENT) !== 0) throw new Error(`the names of ${path} stay away`)
    return Array.from(
      rows.entries(row),
      (entry) => [rows.name(entry), tables.w[entry + DentryField.CHILD]!] as const,
    ).toSorted(([one], [other]) => (one < other ? -1 : 1))
  }
  private rowAt(path: string): number {
    let [row, at] = [ROOT_INO, "/"]
    for (const name of path.split("/").slice(1)) {
      const found = this.namesIn(at, row).find(([here]) => here === name)
      at = below(at, name)
      if (!found) throw new Error(`${at} is gone`)
      row = found[1]
    }
    return row
  }
}
function brought(what: string, errno: number): void {
  if (errno !== 0) throw new Error(`${what}: ${errno}`)
}
/** All files with their bytes, one in each line. What is only on the disk comes from there. */
export function linesOf(tables: LiveTables, disk: SharedDisk): string[] {
  const live = new LiveFiles(tables, disk)
  live.look("/", ROOT_INO)
  return live.lines
}

/** Whom a handle belongs to that the first Worker has opened for itself. */
const FIRST_WORKER = MAX_FILES + WORKER + 1
/**
 * Leaves a handle in the live tables as a Worker does that has opened one file after another for itself, and closed each. The recorded
 * runs have looked at the volume like that, so the next file that a program opens gets its handle from there. No call of the Rust core
 * opens a file to read it for a Worker, and the rows are read without one, so this says it.
 */
function leaveClosed({ w, at }: LiveTables, flags: number): void {
  const free = w[Head.HANDLE_FREE]!
  const handle = free === 0 ? w[Head.HANDLE_HIGH]! : free
  if (handle >= at.handles) throw new Error("no handle is free")
  if (free === 0) w[Head.HANDLE_HIGH] = handle + 1
  const row = at.handle + handle * HandleField.WORDS
  const next = w[row + HandleField.NEXT]!
  w.fill(0, row, row + HandleField.WORDS)
  w[row + HandleField.FLAGS] = flags
  w[row + HandleField.OWNER] = FIRST_WORKER
  w[row + HandleField.NEXT] = free === 0 ? 0 : next
  w[Head.HANDLE_FREE] = handle
}

/** So often a call may need the disk. Each time it gets something, so a file of any test here needs fewer. */
const MOST_ANSWERS = 1000
/** Counts a volume that was opened anew, and by which build. That has to be the one that has saved it. */
function reopened(page: RustCore, live: World): void {
  if (page.modules.kernel !== (live.kernel.core as RustCore).modules.kernel)
    throw new Error("another build than the one that has saved the volume opens it anew")
  done[
    page instanceof CheckedCore ? "reopened by the checked build" : "reopened by the plain build"
  ]++
}
/** What the page's calls say of a volume that was opened anew. None of them may fail, and none may say less than there is. */
class SavedFiles {
  readonly lines: string[] = []
  private readonly files: PageFilesInRust
  /** The process as which the page opens files. */
  private readonly slot: number
  constructor(
    private readonly page: OwnPage,
    private readonly disk: SharedDisk,
    live: World,
  ) {
    this.files = page.rust
    let own: { readonly core: RustCore; readonly process: number } | undefined
    page.core.make(PAGE_ITSELF, (_, core, process) => {
      own = { core, process }
      return 0
    })
    if (!own) throw new Error("the page has no process")
    reopened(own.core, live)
    this.slot = own.process
  }
  /** Makes the call until it needs nothing more of the disk. */
  private made<T>(what: string, call: () => T | number | undefined): T | number {
    for (let time = 0; time < MOST_ANSWERS; time++) {
      const answer = call()
      if (answer === undefined) throw new Error(`${what}: no answer`)
      if (answer !== BLOCK) {
        this.files.over()
        if (typeof answer === "number" && answer < 0) throw new Error(`${what}: ${answer}`)
        return answer
      }
      if (!this.disk.serveLoads()) throw new Error(`${what}: it waits, and the disk was not asked`)
    }
    throw new Error(`${what}: it always waits`)
  }
  private count(what: string, call: () => number | undefined): number {
    const answer = this.made<number>(what, call)
    if (!Number.isSafeInteger(answer)) throw new Error(`${what}: ${answer} is no count`)
    return answer
  }
  look(path: string): void {
    const facts = this.made(`look at ${path}`, () => this.files.look(path))
    if (typeof facts === "number" || !facts.stat) throw new Error(`${path} isn't there`)
    const { stat } = facts
    this.lines.push(lineOf(path, stat, this.says(path, stat)))
    if (stat.type !== FileType.DIR) return
    for (const name of this.namesIn(path)) this.look(below(path, name))
  }
  private says(path: string, stat: Stat): string {
    if (stat.type === FileType.LINK) return ` ${this.linkText(path, stat)}`
    return hasContents(stat) ? contentsOf(this.bytesOf(path, stat)) : ""
  }
  private linkText(path: string, { size }: Stat): string {
    const text = this.made(`readlink ${path}`, () => this.files.readlink(path))
    if (typeof text !== "string" || text.length !== size)
      throw new Error(`the text of ${path} has not its ${size} bytes: ${text}`)
    return text
  }
  private whileOpen<T>(path: string, flags: number, use: (handle: number) => T): T {
    const handle = this.count(`open ${path}`, () => this.files.open(path, flags, 0, AS_ITSELF))
    if (handle === 0) throw new Error(`open ${path}: no handle`)
    const own = this.files.descriptorOf(handle)
    if (!own) throw new Error(`open ${path}: no descriptor`)
    const { fd } = own
    if (!this.hasDescriptor(fd) || !this.hasHandle(handle)) throw new Error(`${path} isn't open`)
    const answer = use(handle)
    const closed = this.count(`close ${path}`, () => this.files.close(handle))
    if (closed !== 0 || this.files.descriptorOf(handle)) throw new Error(`${path} stays open`)
    // The page forgets a file as soon as the call says 0. Only the tables tell whether it was closed.
    if (this.hasDescriptor(fd)) throw new Error(`${path} keeps descriptor ${fd}`)
    if (this.hasHandle(handle)) throw new Error(`${path} keeps handle ${handle}`)
    return answer
  }
  private hasDescriptor(fd: number): boolean {
    return this.page.world.kernel.file(this.slot, fd) !== NONE
  }
  private hasHandle(handle: number): boolean {
    const { w, at } = this.page.world.files
    return w[at.handle + handle * HandleField.WORDS + HandleField.INODE] !== 0
  }
  private bytesOf(path: string, { size }: Stat): Uint8Array {
    const bytes = new Uint8Array(size)
    const fill = (handle: number): void => {
      for (let done = 0; done < size;) {
        const room = bytes.subarray(done)
        const what = `read ${path} from ${done} on`
        const count = this.count(what, () => this.files.read(handle, room, done))
        if (count === 0 || count > room.length) throw new Error(`${what}: ${count} bytes`)
        done += count
      }
      const more = this.count(`read behind ${path}`, () =>
        this.files.read(handle, new Uint8Array(1), size),
      )
      if (more !== 0) throw new Error(`${path} has more than ${size} bytes`)
    }
    this.whileOpen(path, OpenFlag.READ, fill)
    return bytes
  }
  private namesIn(path: string): string[] {
    let names: string[] = []
    const list = (handle: number): number =>
      this.count(`list ${path}`, () => {
        names = []
        return this.files.readdir(handle, 0, (name) => names.push(name) > 0)
      })
    const ended = this.whileOpen(path, OpenFlag.READ | OpenFlag.DIRECTORY, list)
    if (ended !== 0) throw new Error(`list ${path}: ${ended}`)
    for (const itself of [".", ".."])
      if (!names.includes(itself)) throw new Error(`${path} has no ${itself}`)
    return names.filter((name) => name !== "." && name !== "..").toSorted()
  }
}
/** Room for all names of any volume here at once, and few processes, because each look makes tables of its own. */
const ANEW = { rows: 4096, pages: 1024, processes: 32 } as const
/** What a new page finds in the volume of `file`, which `live` has saved, on tables that have nothing else. */
export function foundIn(file: MemoryFile, live: World): string[] {
  const at = kernelLayout(ANEW)
  const memory = tablesFor(at, live.kernel.memory)
  const side = diskSide(memory, at)
  const disk = side.wakes(
    openVolume(memory, at, DISK_OWNER + 1, file, undefined, undefined, side.make),
  )
  const saved = new SavedFiles(new OwnPage(newWorker(memory, at, WORKER, [])), disk, live)
  saved.look("/")
  return saved.lines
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
  "reopened by the plain build": 0,
  "reopened by the checked build": 0,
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
    const {
      kernel,
      side: { make, answered, letGo, namesGo },
    } = diskWorker(memory, at)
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
        if (!side.runners.has(slot)) continue
        done["calls in a save"]++
        made.push(Promise.resolve(side.dispatch(slot, step)))
      }
    }
    // On a full disk a call may wait for the next save, and one that waits for names first would come too late for this one.
    if (this.isFull && side.habits.namesAreAway) this.bringNames()
    this.inTheMiddle = { left, act }
    let said = 0
    // The disk Worker puts something down only when nobody waits for a save.
    const partial = isPutDown && !this.isAsked
    side.dispatched.calls.push(`disk ${partial ? "putDown" : "commit"}(${left})`)
    if (partial) disk.putDown()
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
    const live = this.side.workers[0]!
    const { files } = live
    const look = new LiveFiles(files, this.disk)
    this.bringing(() => look.look("/", ROOT_INO))
    leaveClosed(files, look.opened)
    const here = this.savedOnes(look.lines)
    const crashed = this.file.crashed(() => false)
    const saved = this.savedOnes(foundIn(crashed, live))
    const without = (lines: readonly string[], others: readonly string[]): string[] => {
      const known = new Set(others)
      return lines.filter((line) => !known.has(line)).slice(0, MOST_TOLD)
    }
    this.side.wrong.push(
      ...without(here, saved).map((line) => `not saved: ${line}`),
      ...without(saved, here).map((line) => `only saved: ${line}`),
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
  return {
    text: "save",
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
