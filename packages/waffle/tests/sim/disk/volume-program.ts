import {
  StoreErrno as Errno,
  FileType,
  newStat,
  OpenFlag,
  ROOT_INO,
  SOURCE_WORDS,
  type StoreStat as Stat,
  Time,
  Files,
  Saved,
  TYPE_SHIFT,
  USER,
  FIRST_PROCESS_LOAD,
  kernelLayout,
  Waiter,
  DiskHold,
  END,
  FileState,
  Head,
  InodeField,
  layoutOf,
  LOAD_NAMES,
  LOAD_ROOM,
  LoadField,
  LoadState,
  ModeFlag,
  PAGE,
  SharedLock,
  checksum,
  stepPages,
} from "../../kernel/core.ts"
import { nsAt } from "../../../store/time.ts"
import { BLOCK as WAIT } from "../../../kernel/abi/calls.ts"
import { Damaged } from "../../../store/disk/damage.ts"
import { type SharedDisk } from "../../../store/disk/disk.ts"
import { HandleLost, VolumeFile, type SiteStorage } from "../../../store/disk/disk-file.ts"
import { fileState, letGo, lostSince, takeBack } from "../../../store/disk/disk-hold.ts"
import { runDisk, type DiskSleep, type OpenFile } from "../../../store/disk/disk-loop.ts"
import { rescueLater, rescueVolume } from "../../../store/disk/rescue.ts"
import { Index, readInode } from "../../../store/disk/index.ts"
import { leadsToSame, R, readRoots } from "../../../store/disk/root.ts"
import { ROOT_BLOCKS } from "../../../store/disk/space.ts"
import type { Emptied } from "../../../store/disk/emptied.ts"
import { Tree } from "../../../store/disk/tree.ts"
import { openVolume } from "../../../store/disk/volume.ts"
import type { Elsewhere } from "./picture.ts"

/** Numbers of the disk Worker and of the program that uses the volume. */
const DISK = 1
const WRITER = 2
const INODES = 128
/** What a symbolic link says takes many of these. */
const DENTRIES = 8192
const HANDLES = 16
/** The smallest one. The store needs to know from it how many processes there can be. */
const KERNEL = kernelLayout({ processes: 32, pipes: 16, blocks: 32 })
/** What `onSync` answers for a call that now waits for the disk Worker. */
const WAITING = 1

/** The time of a Worker that sleeps without giving its turn away. */
export interface Clock {
  now: number
  /** How far the date is from where it was when the volume was made, beyond the time that has passed. */
  ahead: number
}
const FIRST_DATE = Date.UTC(2026, 0, 1)

/** The folder that each mount empties, once `emptyOld` has said how many files it began with. No program touches it. */
const OLD = "/old"
/** Its mode is the one that a test's folders have, as far as a picture shows it. */
const EMPTIED: Emptied = { name: OLD.slice(1), mode: 0o755, owner: USER }
let oldFiles = 0
export function emptyOld(files: number): void {
  oldFiles = files
}
/** It has folders with so many files each. The tables have room for the names of one. */
const OLD_FOLDER = 50

/** What the disk Worker needs from the page. */
export interface DiskWaits {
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

/** What the volume gives a file, and has to keep: a number, and when the file changed, in nanoseconds. */
export interface Facts {
  readonly number: number
  readonly changed: bigint
  readonly modified: bigint
  /** Of its contents alone. */
  readonly contents: bigint
}
type DirSink = Parameters<Files["readdir"]>[2]

const factsIn = ({ ino, times }: Stat): Facts => ({
  number: ino,
  changed: nsAt(times, Time.CHANGED),
  modified: nsAt(times, Time.MODIFIED),
  contents: nsAt(times, Time.CONTENTS),
})

/** One name as the mounted volume shows it. `errno` says why its contents could not be read. */
export interface FoundEntry {
  readonly path: string
  readonly type: number
  readonly mode: number
  readonly links: number
  readonly bytes: Uint8Array
  readonly target: string
  readonly errno: number
  readonly facts: Facts
  /** Its contents are not in the volume. */
  readonly elsewhere?: Elsewhere
}
/** Eight words that stand for contents, like their SHA-256. Some are 0, also the last one. */
function hashWords(stamp: number): Int32Array {
  return Int32Array.from({ length: SOURCE_WORDS }, (_, i) =>
    i % 3 === 1 ? 0 : Math.imul(stamp + i, 0x9e3779b1),
  )
}
const hashText = (words: Int32Array): string =>
  Array.from(words, (word) => (word >>> 0).toString(16)).join(" ")

/** Time that has passed in timers. The clock of the programs does not know it. */
const waited = performance.now.bind(performance)
/** What happens when a Worker gives the store's lock back. Between two such stretches others can change everything. */
let onUnlocked = (): void => {}
const { drop, stepAside } = SharedLock.prototype
/** The program is ended here, between two steps of a call. */
class Ended extends Error {}
let isEndedAfterStep = false
SharedLock.prototype.stepAside = function stepAsideOrEnd(): void {
  if (isEndedAfterStep) throw new Ended()
  stepAside.call(this)
}
SharedLock.prototype.drop = function dropAndPause(): void {
  drop.call(this)
  onUnlocked()
}

/** Hears what the store logs: that something could not be written, or not be read before a write. */
let onLogged = (text: string): void => {
  throw new Error(`the store logs: ${text}`)
}
export function hearLogs(listener: (text: string) => void): void {
  onLogged = listener
}
console.error = (...what: readonly unknown[]) => onLogged(what.map(String).join(" "))

/** An `fsync` that waits for the disk Worker. */
interface Waiting {
  readonly ticket: number
  readonly answer: (result: number) => void
}

/** A page that a program waits for, or with `LOAD_NAMES` the names of a directory, or room for others with `LOAD_ROOM`. */
interface AwaitedPage {
  readonly row: number
  readonly first: number
}
/** Where a program says which page it needs. */
const OWN_LOAD = Head.LOADS + WRITER * LoadField.WORDS

export { Damaged, Errno, FileType }

/** The shipped volume with one program on it, in one Worker: whoever drives it decides who runs when. */
export class Volume {
  /** True while the disk Worker is at work, so that a call cannot wait for it. */
  private isBusy = false
  private waiting: Waiting[] = []
  private awaited: AwaitedPage | undefined
  /** What the disk Worker answered last to a program that waited, until that has made its call again. */
  private answer: (AwaitedPage & { readonly errno: number }) | undefined
  /** The page that a program waited for is there, or cannot be had. */
  onPage = (): void => {}
  private readonly store: Files
  private readonly disk: SharedDisk
  private readonly w: Int32Array
  private readonly file: OpenFile
  /** Only a rescue can miss something. This one says that it has every part of the tree and of the log. */
  readonly saysAllIsThere: boolean = true

  constructor({ file, pages, checkpointAt, clock, isRescue, isLater }: MountOptions) {
    this.file = file
    performance.now = () => clock.now + waited()
    Date.now = () => Math.floor(FIRST_DATE + clock.now + clock.ahead)
    // The tables of the kernel are not there, only the volume.
    const loads = FIRST_PROCESS_LOAD + KERNEL.processes
    const at = {
      ...KERNEL,
      ...layoutOf({ inodes: INODES, dentries: DENTRIES, handles: HANDLES, pages, loads }),
    }
    const memory = new SharedArrayBuffer(at.bytes)
    if (isLater) this.disk = rescueLater(memory, at, DISK, file)!.disk
    else if (isRescue) {
      const { disk, missing } = rescueVolume(memory, at, DISK, file)
      this.disk = disk
      this.saysAllIsThere = missing.nodes === 0 && !missing.isLogCut
    } else
      this.disk = openVolume(memory, at, DISK, file, undefined, oldFiles > 0 ? EMPTIED : undefined)
    this.store = new Files(memory, at, WRITER)
    this.w = this.store.w
    this.disk.checkpointAt = checkpointAt
    this.disk.onAnswered = () => {
      this.answerSyncs()
      this.answerLoad()
    }
    this.store.onSync = () => this.commitNow()
    this.store.loader = {
      load: (row, first, count) => this.load(row, first, count),
      names: (directory) => this.load(directory, LOAD_NAMES, 0),
      room: (count) => this.load(0, LOAD_ROOM, count),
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

  /** The page hears that saved changes are missing, and since when. */
  get lostSince(): number | undefined {
    return lostSince(this.w)
  }
  /** Commits after a gap that can still be read, by their numbers. */
  get later(): readonly number[] {
    return this.disk.loss?.later.groups.map(({ number }) => number) ?? []
  }
  /** The number of the last commit. */
  get group(): number {
    return this.disk.log.group
  }
  /** Save now, while nobody else runs. */
  saveNow(): number {
    return this.store.sync()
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
  /** Free all of the old folder. Returns what is wrong with the volume after that. */
  freeOld(): readonly string[] {
    // A mount that saves nothing of its own leaves it alone.
    this.chmod("/", 0o755)
    this.saveNow()
    this.rest()
    const errno = this.saveNow()
    const { index } = this.disk
    const saves = errno === 0 ? [] : [`nothing is saved any more: errno ${errno}`]
    const isGone = index.orphans().length === 0
    return index.problems().concat(saves, isGone ? [] : ["files without a name are left"])
  }

  /** The disk Worker sleeps with its file open. Otherwise a program has to wait until it comes round to an answer. */
  private get canAnswer(): boolean {
    return !this.isBusy && !this.isAway && !this.file.isLost
  }
  /** A program that has no room asks for a commit, and the disk Worker makes one at once. */
  private commitNow(): number {
    if (!this.canAnswer) return -Errno.AGAIN
    const want = this.w[Head.SYNC_WANT]!
    this.disk.save()
    return this.file.isLost ? -Errno.AGAIN : this.disk.answer(want)
  }

  /**
   * Ask for pages or names as a program does. While the disk Worker sleeps, it answers at once. Otherwise the call ends with
   * `AGAIN`, and has to be made again when the answer is there.
   */
  private load(row: number, first: number, count: number): number {
    const { w, answer } = this
    // There is one place to ask in, and another program waits there.
    if (this.awaited) return -Errno.AGAIN
    this.answer = undefined
    if (answer && answer.row === row && answer.first === first && answer.errno !== 0)
      return answer.errno
    w[OWN_LOAD + LoadField.INODE] = row
    w[OWN_LOAD + LoadField.FIRST] = first
    w[OWN_LOAD + LoadField.COUNT] = count
    Atomics.store(w, OWN_LOAD + LoadField.STATE, LoadState.ASKED)
    Atomics.add(w, Head.DISK_WAKE, 1)
    if (!this.canAnswer) return this.awaitPage(row, first)
    try {
      this.disk.serveLoads()
    } catch (error) {
      if (!(error instanceof HandleLost)) throw error
      return this.awaitPage(row, first)
    }
    return w[OWN_LOAD + LoadField.ERRNO]!
  }
  /** What a call answers that has to wait. */
  private toWait: number = -Errno.AGAIN
  private awaitPage(row: number, first: number): number {
    this.awaited = { row, first }
    return this.toWait
  }
  private answerLoad(): void {
    const { w, awaited } = this
    if (!awaited || Atomics.load(w, OWN_LOAD + LoadField.STATE) !== LoadState.DONE) return
    this.answer = { ...awaited, errno: w[OWN_LOAD + LoadField.ERRNO]! }
    this.awaited = undefined
    this.onPage()
    // By now that call has been made again. If it went another way and did not take the answer, the next one must not get it.
    this.answer = undefined
  }
  /** A call ended because it has to wait for a page. */
  get waitsForPage(): boolean {
    return this.awaited !== undefined
  }
  /** A program waits for the disk Worker. */
  get isAwaited(): boolean {
    return this.waitsForPage || this.waiting.length > 0
  }

  /** The disk Worker's whole life. `sleep` runs the program's calls. */
  run({ sleep, pause, takeLock }: DiskWaits): Promise<never> {
    this.isBusy = true
    onUnlocked = () => {
      if (this.isBusy) pause()
    }
    const { w, at } = this.store
    const { disk, file } = this
    return runDisk({
      w,
      at,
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

  /** Whether everything that changed has been taken by a commit. */
  get isTaken(): boolean {
    const { w } = this
    return [Head.DIRTY_INODES, Head.DIRTY_DENTRIES, Head.DIRTY_PAGES].every((at) => w[at] === END)
  }

  /** `fsync`. The answer, 0 or -errno, comes at once when there is nothing to wait for. */
  sync(answer: (result: number) => void): void {
    const { onSync } = this.store
    this.store.onSync = () => {
      this.waiting.push({ ticket: this.store.askSync(), answer })
      return WAITING
    }
    try {
      const result = this.store.sync()
      if (result !== WAITING) answer(result)
    } finally {
      this.store.onSync = onSync
    }
  }

  answerSyncs(): void {
    const done = this.w[Head.SYNC_DONE]!
    const result = 0 - this.w[Head.SYNC_ERRNO]!
    const answered = this.waiting.filter(({ ticket }) => done - ticket >= 0)
    this.waiting = this.waiting.filter(({ ticket }) => done - ticket < 0)
    for (const { answer } of answered) answer(result)
  }

  /** Whether a call may fail like this on a healthy disk: it would have had to wait for a commit. */
  mayRefuse(result: number): boolean {
    return result === -Errno.AGAIN
  }

  /** A longer write is several changes, and a crash can come between them. */
  get longestChange(): number {
    return stepPages(this.store.at) * PAGE
  }

  // ---- Calls, each with its result or -errno ----

  open(path: string, mode: number): number {
    return this.store.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE, mode)
  }
  openEmptied(path: string, mode: number): number {
    return this.store.open(
      ROOT_INO,
      path,
      OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE | OpenFlag.TRUNC,
      mode,
    )
  }
  /** A program of the system image: `stamp` stands for its contents, which are not in the volume. */
  install(path: string, stamp: number, size: number): number {
    return this.store.imageFile(path, hashWords(stamp), size)
  }
  /** A new file whose contents come later. */
  pend(path: string, stamp: number, size: number): number {
    return this.store.pend(path, hashWords(stamp), size)
  }
  /**
   * Bring the contents of an open file, or nothing when it has them. With only the first ones of all `bytes` it is as if
   * whoever brings them ended on the way: the last step then answers `IO`, and those before it are done.
   */
  fill(handle: number, bytes: Uint8Array): number {
    const { store } = this
    const row = store.inoOf(handle)
    const source = store.sourceOf(row)
    if (!source) return 0
    // As in the kernel, the same call then goes on where it was.
    this.toWait = WAIT
    store.waiter = Waiter.OWN
    try {
      const result = store.waited(store.fillContents(row, source, bytes))
      return result === WAIT ? -Errno.AGAIN : result
    } finally {
      store.waiter = Waiter.NOBODY
      this.toWait = -Errno.AGAIN
    }
  }
  /** What `fill` answers when `bytes` are not all of the contents. */
  isPart(result: number): boolean {
    return result === -Errno.IO
  }
  /** Whoever makes this call is ended after its first step. Without an answer it had more than that one. */
  begin(call: () => number): number | undefined {
    isEndedAfterStep = true
    try {
      return call()
    } catch (error) {
      if (error instanceof Ended) return undefined
      throw error
    } finally {
      isEndedAfterStep = false
    }
  }
  /** What the volume then says about a file. */
  hashOf(stamp: number): string {
    return hashText(hashWords(stamp))
  }
  close(handle: number): number {
    return this.store.close(handle)
  }
  write(handle: number, bytes: Uint8Array, at: number): number {
    return this.store.write(handle, bytes, at)
  }
  truncate(handle: number, length: number): number {
    return this.store.truncate(handle, length)
  }
  rename(from: string, to: string): number {
    return this.store.rename(ROOT_INO, from, ROOT_INO, to)
  }
  unlink(path: string): number {
    return this.store.unlink(ROOT_INO, path)
  }
  link(from: string, to: string): number {
    return this.store.link(ROOT_INO, from, ROOT_INO, to)
  }
  symlink(target: string, path: string): number {
    return this.store.symlink(target, ROOT_INO, path)
  }
  mkdir(path: string, mode: number): number {
    return this.store.mkdir(ROOT_INO, path, mode)
  }
  rmdir(path: string): number {
    return this.store.rmdir(ROOT_INO, path)
  }
  chmod(path: string, mode: number): number {
    return this.store.chmod(ROOT_INO, path, mode)
  }

  sizeOf(path: string): number {
    const stat = newStat()
    return this.store.stat(ROOT_INO, path, false, stat) < 0 ? -1 : stat.size
  }
  factsOf(path: string): Facts | undefined {
    const stat = newStat()
    return this.store.stat(ROOT_INO, path, false, stat) < 0 ? undefined : factsIn(stat)
  }

  /** One call: the bytes there, or -errno. It can answer fewer than there are, and none only at the end. */
  read(handle: number, from: number, length: number): Uint8Array | number {
    const there = Math.max(0, this.store.size(handle) - from)
    const bytes = new Uint8Array(Math.min(length, there))
    const got = this.store.read(handle, bytes, from)
    return got < 0 ? got : bytes.subarray(0, got)
  }
  /** All bytes of an open file, or -errno. */
  contents(handle: number): Uint8Array | number {
    const bytes = new Uint8Array(this.store.size(handle))
    let got = 0
    // A read ends before a page that it cannot get. Only the next one says why.
    while (got < bytes.length) {
      const more = this.store.read(handle, bytes.subarray(got), got)
      if (more < 0) return more
      if (more === 0) break
      got += more
    }
    return bytes.subarray(0, got)
  }

  // ---- What the volume shows ----

  everything(): FoundEntry[] {
    const found = this.survey()
    const unread = found.find(({ type, errno }) => type === FileType.DIR && errno !== 0)
    if (unread) throw new Error(`directory ${unread.path} cannot be read: ${unread.errno}`)
    return found
  }

  /** The same, and a directory that cannot be read has its `errno` too. The top one is there only then, as "/". */
  survey(): FoundEntry[] {
    const found: FoundEntry[] = []
    const directories = [this.entry("/")]
    while (directories.length > 0) {
      const directory = directories.pop()!
      const { path } = directory
      const names = this.namesIn(path)
      if (typeof names === "number") {
        found.push({ ...directory, errno: names })
        continue
      }
      if (path !== "/") found.push(directory)
      const entries = names.map((name) => this.entry(path === "/" ? `/${name}` : `${path}/${name}`))
      for (const entry of entries) (entry.type === FileType.DIR ? directories : found).push(entry)
    }
    return found
  }

  /** Or why they cannot be read. */
  private namesIn(directory: string): string[] | number {
    const names: string[] = []
    const handle = this.store.open(ROOT_INO, directory, OpenFlag.DIRECTORY, 0)
    if (handle < 0) return -handle
    const sink: DirSink = (name) => {
      if (name !== "." && name !== "..") names.push(name)
      return true
    }
    const errno = -this.store.readdir(handle, 0, sink)
    this.store.close(handle)
    return errno > 0 ? errno : names
  }

  /** What a program may do with a file, and whether it is one of the system image. */
  private modeOf({ row, mode }: Stat): number {
    const { w, at } = this.store
    return (
      (mode & 0o777) | (w[at.inode + row * InodeField.WORDS + InodeField.MODE]! & ModeFlag.OF_IMAGE)
    )
  }
  private entry(path: string): FoundEntry {
    const stat = newStat()
    const errno = -this.store.stat(ROOT_INO, path, false, stat)
    const facts = factsIn(stat)
    const mode = errno === 0 && stat.type === FileType.FILE ? this.modeOf(stat) : stat.mode & 0o777
    const entry = {
      path,
      facts,
      type: stat.type,
      mode,
      links: stat.nlink,
      bytes: new Uint8Array(0),
      target: "",
      errno,
    }
    if (errno !== 0 || stat.type === FileType.DIR) return entry
    if (stat.type === FileType.LINK) {
      const target = this.store.readlink(ROOT_INO, path)
      return typeof target === "number" ? { ...entry, errno: -target } : { ...entry, target }
    }
    // Whatever pages it has do not count.
    if (stat.aux !== 0)
      return { ...entry, elsewhere: { hash: hashText(stat.source), size: stat.size } }
    const handle = this.store.open(ROOT_INO, path, OpenFlag.READ, 0)
    if (handle < 0) return { ...entry, errno: -handle }
    const bytes = this.contents(handle)
    this.store.close(handle)
    return typeof bytes === "number" ? { ...entry, errno: -bytes } : { ...entry, bytes }
  }
}

const VOLUME = "volume"
/** The volume's file, opened as the disk Worker opens it. */
export async function openFile(storage: SiteStorage): Promise<VolumeFile> {
  return VolumeFile.open(VOLUME, await VolumeFile.root(storage), storage)
}

export function mount(options: MountOptions): Volume {
  return new Volume(options)
}
const NO_FACTS: Facts = { number: 0, changed: 0n, modified: 0n, contents: 0n }
/** Every other file of the old folder has a page. */
const oldBytes = (index: number): Uint8Array =>
  index % 2 === 0 ? new Uint8Array(PAGE).fill(index) : new Uint8Array(0)
/** What the files of the old folder have. Nobody sees them any more, but a rescue puts them into `lost+found`. */
export const oldEntries = (): readonly FoundEntry[] =>
  Array.from({ length: oldFiles }, (_, index) => ({
    path: `${OLD}/${Math.floor(index / OLD_FOLDER)}/${index}`,
    type: FileType.FILE,
    mode: 0o644,
    links: 1,
    bytes: oldBytes(index),
    target: "",
    errno: 0,
    facts: NO_FACTS,
  }))
/** The folder that later mounts empty, with so many files, half of them with contents. */
export function fillOld(options: MountOptions, files: number): void {
  const volume = new Volume(options)
  const done = [volume.mkdir(OLD, 0o755)]
  for (let i = 0; i < files; i++) {
    const folder = `${OLD}/${Math.floor(i / OLD_FOLDER)}`
    if (i % OLD_FOLDER === 0) done.push(volume.saveNow(), volume.mkdir(folder, 0o755))
    const handle = volume.open(`${folder}/${i}`, 0o644)
    done.push(Math.min(handle, 0))
    if (i % 2 === 0) done.push(Math.min(volume.write(handle, oldBytes(i), 0), 0))
    done.push(volume.close(handle))
  }
  done.push(volume.saveNow())
  const errno = done.find((result) => result !== 0)
  if (errno !== undefined) throw new Error(`the old folder cannot be filled: ${errno}`)
}

/** The first words of a piece of the log, as `segment-log.ts` writes them. */
const CHUNK = {
  SUM: 0,
  MAGIC: 1,
  VOLUME: 2,
  GROUP: 3,
  PIECE: 4,
  BYTES: 5,
  FLAGS: 6,
  HEAD: 9,
} as const
const CHUNK_MAGIC = 0x4b4e_4843
/** The commit ends with this piece. */
const IS_LAST = 1

let room = new Int32Array(0)
/** The whole file, always in the same memory. A search looks at some thousand of them in a row. */
function wordsOf(file: OpenFile): Int32Array {
  const length = file.getSize() / 4
  if (room.length < length) room = new Int32Array(length)
  const words = room.subarray(0, length)
  file.read(new Uint8Array(words.buffer, 0, file.getSize()), { at: 0 })
  return words
}

/** A whole piece of the log: the blocks that it is in, and the number of its commit. */
export interface Piece {
  readonly first: number
  readonly last: number
  readonly group: number
}
function pieces(file: OpenFile, root: Int32Array): Piece[] {
  const words = wordsOf(file)
  const found: Piece[] = []
  for (let at = 0; at < words.length; at += PAGE / 4) {
    if (words[at + CHUNK.MAGIC] !== CHUNK_MAGIC || words[at + CHUNK.VOLUME] !== root[R.VOLUME])
      continue
    const end = at + CHUNK.HEAD + words[at + CHUNK.BYTES]! / 4
    if (
      end > words.length ||
      words[at] !== checksum(words, at + CHUNK.MAGIC, end, root[R.VOLUME + 1]!)
    )
      continue
    const [first, last] = [(at * 4) / PAGE, Math.ceil((end * 4) / PAGE) - 1]
    found.push({ first, last, group: words[at + CHUNK.GROUP]! })
  }
  return found
}
/** Every whole piece of the log, also those that nobody needs any more. */
export function logPieces(file: OpenFile): readonly Piece[] {
  const [root] = readRoots(file)
  return root ? pieces(file, root) : []
}

/** The records of a commit, or undefined when it is not there as one whole piece. */
function recordsOf(file: OpenFile, root: Int32Array, group: number): Int32Array | undefined {
  const [piece, other] = pieces(file, root).filter((one) => one.group === group)
  if (!piece || other) return undefined
  const words = wordsOf(file).subarray((piece.first * PAGE) / 4)
  if (words[CHUNK.PIECE] !== 0 || (words[CHUNK.FLAGS]! & IS_LAST) === 0) return undefined
  return words.slice(CHUNK.HEAD, CHUNK.HEAD + words[CHUNK.BYTES]! / 4)
}
/**
 * The files, by their numbers, that lack a page which this commit has written for them. None when a root record leads to a
 * tree with the commit in it, because no mount has to look at its pages then. A commit in several pieces is not looked at
 * either, so nothing is claimed or excused for it.
 */
export function filesHurtIn(file: OpenFile, group: number): ReadonlySet<number> {
  const hurt = new Set<number>()
  const roots = readRoots(file)
  if (roots.length === 0 || roots.some((root) => root[R.LOG_GROUP]! >= group)) return hurt
  const records = recordsOf(file, roots[0]!, group)
  if (!records) return hurt
  const index = new Index(Tree.inMemory())
  index.apply(records, { placed: () => {}, freed: () => {} })
  const words = wordsOf(file)
  index.eachBlock((number, _page, block, sum) => {
    const [from, to] = [(block * PAGE) / 4, ((block + 1) * PAGE) / 4]
    if (to > words.length || checksum(words, from, to, block) !== sum) hurt.add(number)
  })
  return hurt
}

/** Something is in it beside root records. */
const hasContents = (file: OpenFile): boolean =>
  wordsOf(file)
    .subarray((ROOT_BLOCKS * PAGE) / 4)
    .some((word) => word !== 0)

/**
 * What the file tells of commits, wherever it does: the highest one, and whether the two root records lead to different trees.
 * Without a record only that there was something can be said, and `isNameless` does.
 */
export function traces(file: OpenFile): {
  readonly highest: number
  readonly saved: number
  readonly hasTwoTrees: boolean
  readonly isNameless: boolean
} {
  const roots = readRoots(file)
  const [root] = roots
  if (!root) return { highest: 0, saved: 0, hasTwoTrees: false, isNameless: hasContents(file) }
  return {
    highest: Math.max(0, ...pieces(file, root).map(({ group }) => group)),
    saved: Math.max(...roots.map((record) => record[R.LOG_SAVED]!)),
    hasTwoTrees: roots.length > 1 && !leadsToSame(roots[0]!, roots[1]!),
    isNameless: false,
  }
}
