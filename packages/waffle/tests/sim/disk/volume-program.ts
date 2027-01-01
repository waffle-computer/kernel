import {
  FileType,
  newStat,
  OpenFlag,
  SOURCE_WORDS,
  Errno,
  type Stat,
  Time,
} from "../../../kernel/tables/files.ts"
import { Head, PAGE } from "../../../kernel/tables/store.ts"
import { checksum } from "../../../store/log/checksum.ts"
import { pagesPerWrite } from "./sizes.ts"
import { nsAt } from "../../../store/time.ts"
import { Damaged } from "../../../store/disk/damage.ts"
import { VolumeFile, type SiteStorage } from "../../../store/disk/disk-file.ts"
import type { OpenFile } from "../../../store/disk/disk-loop.ts"
import { Index } from "../../../store/disk/index.ts"
import { findRoots, leadsToSame, R, readRoots } from "../../../store/disk/root.ts"
import { NUMBERS_LEFT_OUT } from "../../../store/disk/segment-log.ts"
import { ROOT_BLOCKS } from "../../../store/disk/space.ts"
import { Tree } from "../../../store/disk/tree.ts"
import { type Calls, Ended, type ProgramCore } from "./calls.ts"
import {
  type Clock,
  DiskSide,
  emptyOld,
  filesIn,
  type MountOptions,
  OLD,
  OLD_FOLDER,
  oldFilesThere,
} from "./disk-side.ts"
import { FileRows } from "./file-rows.ts"
import type { Elsewhere } from "./picture.ts"

let core: ProgramCore
/** The programs of every volume from now on have this one. */
export function useCore(other: ProgramCore): void {
  core = other
}

/** What the volume gives a file, and has to keep: a number, and when the file changed, in nanoseconds. */
export interface Facts {
  readonly number: number
  readonly changed: bigint
  readonly modified: bigint
  /** Of its contents alone. */
  readonly contents: bigint
  /** When somebody has read it. Only a program that sets it changes it. */
  readonly accessed: bigint
}
const factsIn = ({ ino, times }: Pick<Stat, "ino" | "times">): Facts => ({
  number: ino,
  accessed: nsAt(times, Time.ACCESSED),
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
  /** The pages that cannot be read, when somebody has asked for the rest. See `readable`. */
  readonly lacks?: readonly number[]
}
/** A page of a file, and the block that it is in. */
export interface Place {
  readonly path: string
  readonly page: number
  readonly block: number
}
/** Eight words that stand for contents, like their SHA-256. Some are 0, also the last one. */
function hashWords(stamp: number): Int32Array {
  return Int32Array.from({ length: SOURCE_WORDS }, (_, i) =>
    i % 3 === 1 ? 0 : Math.imul(stamp + i, 0x9e3779b1),
  )
}
const hashText = (words: Int32Array): string =>
  Array.from(words, (word) => (word >>> 0).toString(16)).join(" ")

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

export { type Clock, Damaged, emptyOld, Errno, FileType, type MountOptions }

/** How a program opens a file to write, and one that it makes when there is none. */
const FOR_CHANGES = OpenFlag.CREAT | OpenFlag.READ | OpenFlag.WRITE

/** The shipped volume with one program on it, in one Worker: whoever drives it decides who runs when. */
export class Volume extends DiskSide {
  private waiting: Waiting[] = []
  /** The page that a program waited for is there, or cannot be had. */
  onPage = (): void => {}
  private readonly calls: Calls
  private readonly rows: FileRows

  constructor(options: MountOptions) {
    const tables = core(options.pages)
    super(tables, options)
    this.rows = new FileRows(tables)
    this.calls = tables.callsWith(this)
    this.disk.onAnswered = () => {
      this.wakeWaiters()
      this.answerSyncs()
      this.calls.answered(() => this.onPage())
    }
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

  /** A call ended because it has to wait for a page. */
  get waitsForPage(): boolean {
    return this.calls.isWaiting
  }
  /** A program waits for the disk Worker. */
  get isAwaited(): boolean {
    return this.waitsForPage || this.waiting.length > 0
  }

  /** Save now, while nobody else runs. */
  saveNow(): number {
    const { ticket, result } = this.calls.save()
    return ticket === undefined ? result : (this.save() ?? -Errno.AGAIN)
  }
  /** `fsync`. The answer, 0 or -errno, comes at once when there is nothing to wait for. */
  sync(answer: (result: number) => void): void {
    const { ticket, result } = this.calls.save()
    if (ticket === undefined) answer(result)
    else this.waiting.push({ ticket, answer })
  }
  answerSyncs(): void {
    const done = this.w[Head.SYNC_DONE]!
    const answered = this.waiting.filter(({ ticket }) => done - ticket >= 0)
    this.waiting = this.waiting.filter(({ ticket }) => done - ticket < 0)
    const results = answered.map(({ ticket }) => this.calls.saved(ticket))
    for (const [i, { answer }] of answered.entries()) answer(results[i]!)
  }

  /** Whether a call may fail like this on a healthy disk: it would have had to wait for a commit. */
  mayRefuse(result: number): boolean {
    return result === -Errno.AGAIN
  }

  /** A longer write is several changes, and a crash can come between them. */
  get longestChange(): number {
    return pagesPerWrite(this.tables.at) * PAGE
  }

  // ---- Calls, each with its result or -errno ----

  open(path: string, mode: number): number {
    return this.calls.open(path, FOR_CHANGES, mode)
  }
  openEmptied(path: string, mode: number): number {
    return this.calls.open(path, FOR_CHANGES | OpenFlag.TRUNC, mode)
  }
  /** A program of the system image: `stamp` stands for its contents, which are not in the volume. */
  install(path: string, stamp: number, size: number): number {
    return this.calls.install(path, hashWords(stamp), size)
  }
  /** A new file whose contents come later. */
  pend(path: string, stamp: number, size: number): number {
    return this.calls.pend(path, hashWords(stamp), size)
  }
  /**
   * Bring the contents of an open file, or nothing when it has them. With only the first ones of all `bytes` it is as if
   * whoever brings them ended on the way: the last step then answers `IO`, and those before it are done.
   */
  fill(handle: number, bytes: Uint8Array): number {
    return this.calls.fill(handle, bytes)
  }
  /** What `fill` answers when `bytes` are not all of the contents. */
  isPart(result: number): boolean {
    return result === -Errno.IO
  }
  /** Whoever makes this call is ended after its first step. Without an answer it had more than that one. */
  begin(call: () => number): number | undefined {
    const { calls } = this
    calls.endsAfterStep = true
    try {
      return call()
    } catch (error) {
      if (error instanceof Ended) return undefined
      throw error
    } finally {
      calls.endsAfterStep = false
    }
  }
  /** What the volume then says about a file. */
  hashOf(stamp: number): string {
    return hashText(hashWords(stamp))
  }
  close(handle: number): number {
    return this.calls.close(handle)
  }
  write(handle: number, bytes: Uint8Array, at: number): number {
    return this.calls.write(handle, bytes, at)
  }
  truncate(handle: number, length: number): number {
    return this.calls.truncate(handle, length)
  }
  rename(from: string, to: string): number {
    return this.calls.rename(from, to)
  }
  unlink(path: string): number {
    return this.calls.unlink(path)
  }
  link(from: string, to: string): number {
    return this.calls.link(from, to)
  }
  symlink(target: string, path: string): number {
    return this.calls.symlink(target, path)
  }
  mkdir(path: string, mode: number): number {
    return this.calls.mkdir(path, mode)
  }
  rmdir(path: string): number {
    return this.calls.rmdir(path)
  }
  chmod(path: string, mode: number): number {
    return this.calls.chmod(path, mode)
  }

  sizeOf(path: string): number {
    const stat = newStat()
    return this.calls.stat(path, stat) < 0 ? -1 : stat.size
  }
  factsOf(path: string): Facts | undefined {
    const stat = newStat()
    return this.calls.stat(path, stat) < 0 ? undefined : factsIn(stat)
  }

  /** The same of a file that is in memory for certain, without a question to the disk. */
  factsOfFile(number: number): Facts | undefined {
    const found = this.rows.statOfFile(number)
    return found && factsIn(found)
  }
  /** The same of an open file, which may have no name any more. */
  factsOfOpen(handle: number): Facts {
    return factsIn(this.rows.statOf(handle))
  }

  /** One call: the bytes there, or -errno. It can answer fewer than there are, and none only at the end. */
  read(handle: number, from: number, length: number): Uint8Array | number {
    const there = Math.max(0, this.rows.sizeOf(handle) - from)
    const bytes = new Uint8Array(Math.min(length, there))
    const got = this.calls.read(handle, bytes, from)
    return got < 0 ? got : bytes.subarray(0, got)
  }
  /** All bytes of an open file, or -errno. */
  contents(handle: number): Uint8Array | number {
    const bytes = new Uint8Array(this.rows.sizeOf(handle))
    let got = 0
    // A read ends before a page that it cannot get. Only the next one says why.
    while (got < bytes.length) {
      const more = this.calls.read(handle, bytes.subarray(got), got)
      if (more < 0) return more
      if (more === 0) break
      got += more
    }
    return bytes.subarray(0, got)
  }

  /** The same entry with all that can be read of it, page by page. */
  readable(entry: FoundEntry): FoundEntry {
    const handle = entry.type === FileType.FILE ? this.calls.open(entry.path, OpenFlag.READ, 0) : -1
    if (handle < 0) return { ...entry, lacks: [] }
    const bytes = new Uint8Array(this.rows.sizeOf(handle))
    const lacks: number[] = []
    for (let page = 0; page * PAGE < bytes.length; page++) {
      const into = bytes.subarray(page * PAGE, (page + 1) * PAGE)
      if (this.calls.read(handle, into, page * PAGE) !== into.length) lacks.push(page)
    }
    this.calls.close(handle)
    return { ...entry, bytes, lacks }
  }

  /** Which pages of these files are in these blocks. */
  placesOf(found: readonly FoundEntry[], blocks: ReadonlySet<number>): readonly Place[] {
    const places: Place[] = []
    if (blocks.size === 0) return places
    this.disk.index.eachBlock((file, page, block) => {
      if (!blocks.has(block)) return
      // A file can have several names, and all of them lack the page.
      const named = found.filter(({ facts }) => facts.number === file)
      for (const { path } of named) places.push({ path, page, block })
    })
    return places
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
    const handle = this.calls.open(directory, OpenFlag.READ | OpenFlag.DIRECTORY, 0)
    if (handle < 0) return -handle
    const names = this.calls.names(handle)
    this.calls.close(handle)
    if (typeof names === "number") return -names
    return names.filter((name) => name !== "." && name !== "..")
  }

  private entry(path: string): FoundEntry {
    const stat = newStat()
    const errno = -this.calls.stat(path, stat)
    const permissions = stat.mode & 0o777
    const isFile = errno === 0 && stat.type === FileType.FILE
    const entry = {
      path,
      facts: factsIn(stat),
      type: stat.type,
      // What a program may do with a file, and whether it is one of the system image.
      mode: isFile ? permissions | this.rows.imageBitOf(stat.row) : permissions,
      links: stat.nlink,
      bytes: new Uint8Array(0),
      target: "",
      errno,
    }
    if (errno !== 0 || stat.type === FileType.DIR) return entry
    if (stat.type === FileType.LINK) {
      const target = this.calls.readlink(path)
      return typeof target === "number" ? { ...entry, errno: -target } : { ...entry, target }
    }
    // Whatever pages it has do not count.
    if (stat.aux !== 0)
      return { ...entry, elsewhere: { hash: hashText(stat.source), size: stat.size } }
    const handle = this.calls.open(path, OpenFlag.READ, 0)
    if (handle < 0) return { ...entry, errno: -handle }
    const bytes = this.contents(handle)
    this.calls.close(handle)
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
const NO_FACTS: Facts = {
  number: 0,
  changed: 0n,
  modified: 0n,
  contents: 0n,
  accessed: 0n,
}
/** Every other file of the old folder has a page. */
const oldBytes = (index: number): Uint8Array =>
  index % 2 === 0 ? new Uint8Array(PAGE).fill(index) : new Uint8Array(0)
/** What the files of the old folder have. Nobody sees them any more, but a rescue puts them into `lost+found`. */
export const oldEntries = (): readonly FoundEntry[] =>
  Array.from({ length: oldFilesThere() }, (_, index) => ({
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
  /** The sum of the piece before. */
  PREVIOUS: 8,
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

/** The records of a commit, or undefined when a piece of it is missing. An attempt that was cut off can have left another one. */
function recordsOf(file: OpenFile, root: Int32Array, group: number): Int32Array | undefined {
  const own = pieces(file, root).filter((one) => one.group === group)
  const words = wordsOf(file)
  const all = own.map(({ first }) => words.subarray((first * PAGE) / 4))
  const bodies: Int32Array[] = []
  let piece = all.find((one) => one[CHUNK.PIECE] === 0)
  while (piece) {
    const { [CHUNK.SUM]: sum, [CHUNK.FLAGS]: flags = 0, [CHUNK.BYTES]: bytes = 0 } = piece
    bodies.push(piece.subarray(CHUNK.HEAD, CHUNK.HEAD + bytes / 4))
    if ((flags & IS_LAST) !== 0) return joined(bodies)
    piece = all.find((one) => one[CHUNK.PIECE] === bodies.length && one[CHUNK.PREVIOUS] === sum)
  }
  return undefined
}
function joined(parts: readonly Int32Array[]): Int32Array {
  const all = new Int32Array(parts.reduce((sum, { length }) => sum + length, 0))
  let at = 0
  for (const part of parts) {
    all.set(part, at)
    at += part.length
  }
  return all
}

/** A page that a commit has written. */
interface WrittenPage {
  /** The number of its file. */
  readonly file: number
  readonly block: number
  /** The disk has it as the commit has written it. */
  readonly isThere: boolean
}
/**
 * The pages of this commit. Undefined when nobody can say what a mount knows of them: a root record leads to a tree with the commit in
 * it, so not every mount looks at its pages, or a piece of its log is missing.
 */
export function pagesIn(file: OpenFile, group: number): readonly WrittenPage[] | undefined {
  const written: WrittenPage[] = []
  const roots = readRoots(file)
  if (roots.length === 0 || roots.some((root) => root[R.LOG_GROUP]! >= group)) return undefined
  const records = recordsOf(file, roots[0]!, group)
  if (!records) return undefined
  const index = new Index(Tree.inMemory())
  index.apply(records, { placed: () => {}, freed: () => {} })
  const words = wordsOf(file)
  index.eachBlock((number, _page, block, sum) => {
    const [from, to] = [(block * PAGE) / 4, ((block + 1) * PAGE) / 4]
    const isThere = to <= words.length && checksum(words, from, to, block) === sum
    written.push({ file: number, block, isThere })
  })
  return written
}
/** Those of them that are not there. */
export const hurtIn = (file: OpenFile, group: number): readonly WrittenPage[] | undefined =>
  pagesIn(file, group)?.filter(({ isThere }) => !isThere)
const isHurtIn = (file: OpenFile, group: number): boolean => {
  const hurt = hurtIn(file, group)
  return hurt !== undefined && hurt.length > 0
}
/** What a mount that goes by a commit can know to be missing. */
export const Gap = {
  NONE: "none",
  /** Contents of this commit, and a root record counts it. */
  CONTENTS: "contents",
  /** Later commits that were saved. */
  COMMITS: "commits",
} as const
type Gap = (typeof Gap)[keyof typeof Gap]
/**
 * The next commit alone can have been on its way, unless contents of this one are missing. A root record can count the next one, but only
 * a mount that can't read that record goes by this one.
 */
export function gapAfter(file: OpenFile, group: number): Gap {
  const roots = readRoots(file)
  const [root] = roots
  if (!root) return Gap.NONE
  const isHurt = isHurtIn(file, group)
  const counts = (from: number): boolean => roots.some((one) => one[R.LOG_SAVED]! >= from)
  const numbers = pieces(file, root).map((piece) => piece.group)
  const later = numbers.filter((one) => one > group && recordsOf(file, root, one) !== undefined)
  if (later.length === 0) return isHurt && counts(group) ? Gap.CONTENTS : Gap.NONE
  const isSaved = later.some((one) => one > group + 1) || isHurt
  return isSaved ? Gap.COMMITS : Gap.NONE
}

/**
 * The device refuses all of this commit's contents that are missing, and no root record says yet that anything is. `refused`: what a mount
 * can't read. So it can't know. The next one that can read them has to tell.
 */
export function isGapUnseen(file: OpenFile, group: number, refused: ReadonlySet<number>): boolean {
  if (gapAfter(file, group) !== Gap.CONTENTS) return false
  if (readRoots(file).some((root) => root[R.LOST_BLOCK] !== 0)) return false
  return hurtIn(file, group)!.every(({ block }) => refused.has(block))
}

/** A commit that counts only because a root record says so: some of its contents are missing. */
interface OnlyConfirmed {
  /** The last commit before it. A mount without that record goes on from there. */
  readonly before: number
  /** Where the commit and the record are. */
  readonly blocks: readonly number[]
}
/** The last commit, when it is like that and nobody can read a record that says so. `unread`: the places of records that can't be read. */
export function onlyConfirmedIn(
  file: OpenFile,
  unread: ReadonlySet<number>,
): OnlyConfirmed | undefined {
  const roots = readRoots(file)
  const [newest] = roots
  if (!newest) return undefined
  const log = pieces(file, newest)
  const groups = log.map(({ group }) => group)
  const last = Math.max(0, ...groups)
  const placeOf = (root: Int32Array): number => placeIn(file, root)
  const confirming = roots.filter((root) => root[R.LOG_SAVED]! >= last).map(placeOf)
  if (confirming.length === 0 || !confirming.every((block) => unread.has(block))) return undefined
  if (!isHurtIn(file, last)) return undefined
  const read = roots.filter((root) => !unread.has(placeOf(root)))
  const earlier = groups.filter((group) => group < last)
  const own = log.filter(({ group }) => group === last)
  return {
    before: Math.max(0, ...earlier.concat(read.map((root) => root[R.LOG_GROUP]!))),
    blocks: confirming.concat(own.flatMap(({ first, last: end }) => blocksFrom(first, end))),
  }
}
/**
 * After a gap the log begins anew somewhere else, and its numbers go on far above all that the file has. Until the first commit there,
 * only the newest record has the higher number. The older one still leads to the same state by the number that this had.
 */
export const beginsAnew = (file: OpenFile, group: number): boolean =>
  readRoots(file)[0]?.[R.LOG_GROUP] === group
/** Only the newest record says that somebody has seen a loss. A mount that can't read that one hears of the loss again. */
export function hearsOfSeenLoss(file: OpenFile, unread: ReadonlySet<number>): boolean {
  const [newest, older] = readRoots(file)
  if (!newest || !older || !unread.has(placeIn(file, newest))) return false
  return newest[R.LOST_BLOCK] === 0 && older[R.LOST_BLOCK] !== 0
}
/** Which of the two places has this root record. */
function placeIn(file: OpenFile, root: Int32Array): number {
  const words = wordsOf(file)
  return root.every((word, index) => word === words[index]) ? 0 : 1
}
export const blocksFrom = (first: number, last: number): readonly number[] =>
  Array.from({ length: last - first + 1 }, (_, index) => first + index)

/** Something is in it beside root records. */
const hasContents = (file: OpenFile): boolean =>
  wordsOf(file)
    .subarray((ROOT_BLOCKS * PAGE) / 4)
    .some((word) => word !== 0)

/**
 * The first number above those of all files that a root record tells of, or a commit that a mount can find, also behind a gap. After a
 * gap the groups go on far above the others. Without the record of that beginning nothing leads to them.
 */
export function nextNumber(file: OpenFile): number {
  const roots = readRoots(file)
  const [root] = roots
  if (!root) return 0
  const most = Math.max(...roots.map((record) => record[R.LOG_GROUP]!)) + NUMBERS_LEFT_OUT / 2
  const found = pieces(file, root).map(({ group }) => group)
  const groups = Array.from(new Set(found)).filter((group) => group <= most)
  const files = groups.flatMap((group) => {
    const records = recordsOf(file, root, group)
    return records ? Array.from(filesIn(records), (number) => number + 1) : []
  })
  return Math.max(...roots.map((record) => record[R.NEXT_FILE]!), ...files)
}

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
  const { whole: roots, saved: torn = 0 } = findRoots(file)
  const [root] = roots
  if (!root) return { highest: 0, saved: 0, hasTwoTrees: false, isNameless: hasContents(file) }
  return {
    highest: Math.max(0, ...pieces(file, root).map(({ group }) => group)),
    // A part of a record can be all that says that a commit is missing.
    saved: Math.max(torn, ...roots.map((record) => record[R.LOG_SAVED]!)),
    hasTwoTrees: roots.length > 1 && !leadsToSame(roots[0]!, roots[1]!),
    isNameless: false,
  }
}
