import type { Loss } from "./doubt.ts"
import { BLOCK } from "./whole-roots.ts"
import { canonicalEntry, EntryType, pictureOf, type Entry } from "./picture.ts"
import { type Before, NS_PER_MS, timesOf, Touch, wrongAfter } from "./times.ts"
import type { Facts, Place } from "./volume-program.ts"

export const OpKind = {
  WRITE: "write",
  TRUNCATE: "truncate",
  RENAME: "rename",
  UNLINK: "unlink",
  LINK: "link",
  SYMLINK: "symlink",
  MKDIR: "mkdir",
  RMDIR: "rmdir",
  CHMOD: "chmod",
  READ: "read",
  /** Open a file, and throw its contents away with that. */
  EMPTY: "empty",
  /** A program of the system image: say what its contents are, and how long, but not bring them. Or say it anew. */
  INSTALL: "install",
  /** The same for a new file of anybody. */
  PEND: "announce",
  /** Bring the first of the contents that a file was told, and end before the last step. */
  BRING: "bring some of",
  /** Bring all of them. */
  ARRIVE: "bring all of",
  /** Open a file and keep it open, instead of the one before. After that `KEPT` leads to it, with or without a name. */
  KEEP: "keep open",
  SYNC: "sync",
  /** A person has read that changes are missing, or may be, and the page says so. */
  FORGET_LOSS: "forget the loss",
  REST: "rest",
} as const
export type OpKind = (typeof OpKind)[keyof typeof OpKind]

/** What `parentOf` says of everything that is in no other directory. */
export const TOP = ""
/** The node of that one. It is there from the start and in no picture. */
const TOP_NODE = -1
/** Stands for the path of the file that a program keeps open. */
export const KEPT = "the kept file"
const BY_HANDLE: readonly OpKind[] = [
  OpKind.WRITE,
  OpKind.TRUNCATE,
  OpKind.READ,
  OpKind.BRING,
  OpKind.ARRIVE,
]
export function needsKept({ kind, path }: Op): boolean {
  return path === KEPT && BY_HANDLE.includes(kind)
}

/** One request of the program that uses the volume. What a kind does not need is ignored. */
export interface Op {
  readonly kind: OpKind
  readonly path: string
  readonly to: string
  /** Bytes, for a write, a read and a new length. A read of 0 is one of the whole file. */
  readonly at: number
  readonly length: number
  /** What a write consists of. 0 stands for bytes that no other write has. */
  readonly fill: number
  /** Milliseconds to do nothing. */
  readonly ms: number
  /** Asked while the disk Worker is in the middle of a commit, as another program would. */
  readonly busy: boolean
  /** Such a request lets the disk Worker write, flush or give the lock back this many times first. */
  readonly skip: number
  /** Whoever takes contents away is ended after the first step, if there are more. */
  readonly isCutOff: boolean
}

interface Node {
  readonly type: EntryType
  readonly mode: number
  /** Also when they are not in the volume. */
  readonly bytes: Uint8Array
  /** The hash of the contents, when they are not in the volume. */
  readonly hash?: string | undefined
  readonly target: string
  /** What the volume said after the last change. */
  readonly facts?: Facts
  /** The contents at that time. */
  readonly factsFor?: Uint8Array
  /** In which blocks a mount has found its pages. One that was written since is somewhere else. */
  readonly blocks?: ReadonlyMap<number, number> | undefined
  /** Some of them are gone, so a call that needs its contents has no plain answer any more. */
  readonly isHurt?: boolean | undefined
}
/** Which blocks may be missing. */
interface Disk {
  doubtOf(block: number): Loss | undefined
}
/** Pages that a mount cannot read, by the paths of their files. */
export type Lacking = ReadonlyMap<string, readonly number[]>
/** What all states of one volume share, also those that a crash took away. */
interface Known {
  lastNode: number
  /** File numbers that were in a saved state, and whose they are. */
  readonly numbers: Map<number, number>
}

const NO_BYTES = new Uint8Array(0)
const NOTHING_LACKS: Lacking = new Map()
export const FILE_MODE = 0o644
export const DIR_MODE = 0o755
const PROGRAM_MODE = 0o755
const PERMISSIONS = 0o777
/** The mark of a file of the system image. It stays until somebody writes to the file. */
const OF_IMAGE = 0x2000
const LINK_MODE = 0o777

export function parentOf(path: string): string {
  return path.slice(0, path.lastIndexOf("/"))
}

/** What the page has heard of the blocks of a file. */
const doubtsOf = ({ blocks }: Node, disk: Disk): readonly Loss[] =>
  Array.from(blocks?.values() ?? [], (block) => disk.doubtOf(block)).filter(
    (loss) => loss !== undefined,
  )
const hasGone = (losses: readonly Loss[]): boolean => losses.some(({ isGone }) => isGone)
function withoutPages(bytes: Uint8Array, pages: readonly number[]): Uint8Array {
  const left = bytes.slice()
  for (const page of pages) left.fill(0, page * BLOCK, (page + 1) * BLOCK)
  return left
}

/**
 * The tree that a program expects, from its own requests alone. It knows nothing of pages or logs, and of blocks only
 * what `foundIn` says. It never asks the volume.
 */
export class Model {
  /** Nodes by number, so that two names can share one. */
  private readonly nodes = new Map<number, Node>()
  private readonly names = new Map<string, number>()
  /** The node that a program keeps open. */
  private kept = 0
  /** The time of the latest change. */
  private newest = 0n
  /** The volume has said the time of the very last change. */
  private isNewestSaid = false
  /**
   * The latest time that the disk has as soon as it has this state: of what has a name, or of an open file without one that was saved
   * like that. One that is closed before never gets there, and then only this tab knows its time.
   */
  private lasting = 0n
  /** What the clock said when something may have taken a time that nothing with a name shows. */
  private hiddenAt = 0n
  /** What was known before the call that is noted now. */
  private before: Before = { clock: 0n, newest: 0n, hiddenAt: 0n, isSaid: false }
  /** What that call has changed. */
  private readonly touched = new Map<number, Touch>()
  constructor(private readonly known: Known = { lastNode: 0, numbers: new Map() }) {
    const top = { type: EntryType.DIR, mode: DIR_MODE, bytes: NO_BYTES, target: "" }
    this.nodes.set(TOP_NODE, top)
  }

  /** For what the next call changes. `ms` is what the clock says then. `isMounted`: the tab has this state from the disk. */
  copy(ms: number, isMounted = false): Model {
    const other = new Model(this.known)
    for (const [number, node] of this.nodes) other.nodes.set(number, node)
    for (const [path, number] of this.names) other.names.set(path, number)
    other.kept = this.kept
    const isForgotten = isMounted && this.lasting < this.newest
    other.newest = isForgotten ? this.lasting : this.newest
    other.isNewestSaid = this.isNewestSaid && !isForgotten
    other.lasting = this.lasting
    other.hiddenAt = this.hiddenAt
    other.before = {
      clock: BigInt(ms) * NS_PER_MS,
      newest: other.newest,
      hiddenAt: this.hiddenAt,
      isSaid: other.isNewestSaid,
    }
    return other
  }

  /** Whether the request has one plain answer: success. The writer asks for nothing else. */
  allows({ kind, path, to, length }: Op): boolean {
    switch (kind) {
      case OpKind.SYNC:
      case OpKind.FORGET_LOSS:
      case OpKind.REST:
        return true
      case OpKind.WRITE:
        return this.isWhole(path) || this.isFree(path)
      case OpKind.TRUNCATE:
        return this.isWhole(path) || (this.typeOf(path) === EntryType.FILE && length === 0)
      case OpKind.READ:
        return this.isWhole(path)
      case OpKind.BRING:
      case OpKind.ARRIVE:
        return this.isElsewhere(path)
      case OpKind.INSTALL:
        return path !== KEPT && (this.isFree(path) || this.names.has(path))
      case OpKind.EMPTY:
        return path !== KEPT && (this.isFree(path) || this.typeOf(path) === EntryType.FILE)
      case OpKind.CHMOD:
      case OpKind.KEEP:
        return path !== KEPT && this.typeOf(path) === EntryType.FILE
      case OpKind.UNLINK:
        return this.names.has(path) && this.typeOf(path) !== EntryType.DIR
      case OpKind.LINK:
        return path !== KEPT && this.typeOf(path) === EntryType.FILE && this.isFree(to)
      case OpKind.SYMLINK:
      case OpKind.MKDIR:
      case OpKind.PEND:
        return this.isFree(path)
      case OpKind.RMDIR:
        return this.typeOf(path) === EntryType.DIR && this.isEmpty(path)
      case OpKind.RENAME:
        return this.allowsRename(path, to)
    }
  }

  private allowsRename(from: string, to: string): boolean {
    if (from === to || to.startsWith(`${from}/`) || !this.names.has(from)) return false
    if (this.isFree(to)) return true
    if (!this.names.has(to) || this.names.get(from) === this.names.get(to)) return false
    const isDir = this.typeOf(from) === EntryType.DIR
    if (isDir !== (this.typeOf(to) === EntryType.DIR)) return false
    return !isDir || this.isEmpty(to)
  }

  private isFree(path: string): boolean {
    if (path === KEPT) return false
    const parent = parentOf(path)
    return !this.names.has(path) && this.typeOf(parent) === EntryType.DIR
  }

  private isEmpty(path: string): boolean {
    return !Array.from(this.names.keys()).some((name) => name.startsWith(`${path}/`))
  }

  has(path: string): boolean {
    return path === TOP || this.names.has(path)
  }

  /** A name of everything that the last call has changed and that still has one. */
  touchedPaths(): readonly string[] {
    const named = new Map(Array.from(this.names, ([path, number]) => [number, path] as const))
    named.set(TOP_NODE, TOP)
    return Array.from(this.touched.keys(), (number) => named.get(number)).filter(
      (path) => path !== undefined,
    )
  }
  /** What the volume calls a file, as far as it has said that. */
  fileNumberOf(path: string): number | undefined {
    return this.nodes.get(this.numberOf(path))?.facts?.number
  }
  private numberOf(path: string): number {
    if (path === TOP) return TOP_NODE
    return path === KEPT ? this.kept : (this.names.get(path) ?? 0)
  }
  private typeOf(path: string): EntryType | undefined {
    return this.nodes.get(this.numberOf(path))?.type
  }
  /** A file with all of its contents. */
  private isWhole(path: string): boolean {
    const node = this.nodes.get(this.numberOf(path))
    return node?.type === EntryType.FILE && !node.isHurt
  }

  /** The contents of a file are not in the volume. */
  isElsewhere(path: string): boolean {
    return this.nodes.get(this.numberOf(path))?.hash !== undefined
  }

  bytesOf(path: string): Uint8Array {
    return this.nodes.get(this.numberOf(path))?.bytes ?? NO_BYTES
  }

  // ---- What each finished call changed ----

  created(path: string): void {
    this.add(path, { type: EntryType.FILE, mode: FILE_MODE, bytes: NO_BYTES, target: "" })
  }

  madeDirectory(path: string): void {
    this.add(path, { type: EntryType.DIR, mode: DIR_MODE, bytes: NO_BYTES, target: "" })
  }

  madeLink(path: string, target: string): void {
    this.add(path, { type: EntryType.LINK, mode: LINK_MODE, bytes: NO_BYTES, target })
  }

  private add(path: string, node: Node): void {
    this.isNewestSaid = false
    this.known.lastNode += 1
    this.nodes.set(this.known.lastNode, node)
    this.names.set(path, this.known.lastNode)
    const touch = node.type === EntryType.DIR ? Touch.NAMES : Touch.CONTENTS
    this.touched.set(this.known.lastNode, touch)
    this.changedIn(path)
  }
  /** The directory of this path has got new times too. */
  private changedIn(path: string): void {
    const parent = parentOf(path)
    if (this.has(parent)) this.change(parent, {}, Touch.NAMES)
  }

  wrote(path: string, bytes: Uint8Array, at: number): void {
    const old = this.bytesOf(path)
    const next = new Uint8Array(Math.max(old.length, at + bytes.length))
    next.set(old)
    next.set(bytes, at)
    const [first, end] = [Math.floor(at / BLOCK), (at + bytes.length) / BLOCK]
    const blocks = this.blocksOf(path, (page) => page < first || page >= end)
    this.change(path, { bytes: next, mode: this.ownMode(path), blocks }, Touch.CONTENTS)
  }

  resized(path: string, length: number): void {
    const next = new Uint8Array(length)
    next.set(this.bytesOf(path).subarray(0, length))
    const blocks = this.blocksOf(path, (page) => page * BLOCK < length)
    const isHurt = length > 0 && this.nodes.get(this.numberOf(path))!.isHurt
    const mode = this.ownMode(path)
    const part = { bytes: next, hash: undefined, mode, blocks, isHurt }
    this.change(path, part, Touch.CONTENTS)
  }
  /** Of a file that somebody has written to: it is not the system image's any more. */
  private ownMode(path: string): number {
    return this.nodes.get(this.numberOf(path))!.mode & ~OF_IMAGE
  }

  /** A new file whose contents are these, but not in the volume. Of an empty one there is nothing to come. */
  announced(path: string, bytes: Uint8Array, all: string): void {
    const hash = bytes.length > 0 ? all : undefined
    this.add(path, { type: EntryType.FILE, mode: FILE_MODE, bytes, target: "", hash })
  }
  /** The system image has a program with these contents. False when somebody else has something there, which stays. */
  installs(path: string): boolean {
    if (!this.names.has(path)) return true
    return (this.nodes.get(this.numberOf(path))!.mode & OF_IMAGE) !== 0
  }
  installed(path: string, bytes: Uint8Array, hash: string): void {
    const old = this.nodes.get(this.numberOf(path))
    // It says that already, so nothing changes.
    if (old?.hash === hash && old.bytes.length === bytes.length) return
    if (old) this.change(path, { bytes, hash }, Touch.CONTENTS)
    else
      this.add(path, {
        type: EntryType.FILE,
        mode: PROGRAM_MODE | OF_IMAGE,
        bytes,
        target: "",
        hash,
      })
  }
  /** Some contents are written, which nobody can see. */
  broughtSome(): void {}
  /** All of them. They are what they were, so the file has not changed. */
  arrived(path: string): void {
    const number = this.numberOf(path)
    this.nodes.set(number, { ...this.nodes.get(number)!, hash: undefined })
  }

  changedMode(path: string, permissions: number): void {
    const { mode } = this.nodes.get(this.numberOf(path))!
    this.change(path, { mode: (mode & ~PERMISSIONS) | permissions })
  }

  private change(path: string, part: Partial<Node>, touch: Touch = Touch.ATTRIBUTES): void {
    const number = this.numberOf(path)
    const old = this.nodes.get(number)!
    this.touched.set(number, touch)
    // New contents are in other blocks.
    const fresh = part.bytes ? { blocks: undefined, isHurt: undefined } : {}
    this.isNewestSaid = false
    this.nodes.set(number, { ...old, ...fresh, ...part })
  }

  /**
   * The program closes the file that it keeps open, when the clock says `ms`. Without a name that is its end, and what it has goes
   * with a time of its own.
   */
  closesKept(ms: number): void {
    if (!this.isNamed(this.kept)) this.takesTime(ms)
  }
  private isNamed(number: number): boolean {
    return number === TOP_NODE || Array.from(this.names.values()).includes(number)
  }
  /** A call may have taken a time that no file shows, when the clock said `ms`. */
  takesTime(ms: number): void {
    const clock = BigInt(ms) * NS_PER_MS
    if (clock > this.hiddenAt) this.hiddenAt = clock
  }
  keptOpen(path: string): void {
    this.kept = this.numberOf(path)
  }
  /** The program has the same file open as in `other`. */
  keepsSameAs(other: Model): boolean {
    return this.kept === other.kept
  }
  /** The disk has what `saved` was, with the file that is still open. */
  savedOpen(saved: Model): void {
    const { changed = 0n } = saved.nodes.get(saved.kept)?.facts ?? {}
    if (changed > this.lasting) this.lasting = changed
  }

  linked(path: string, to: string): void {
    this.change(path, {})
    this.names.set(to, this.names.get(path)!)
    this.changedIn(to)
  }

  removed(path: string): void {
    // It may have other names.
    this.change(path, {})
    this.names.delete(path)
    this.changedIn(path)
  }

  renamed(from: string, to: string): void {
    this.change(from, {})
    if (this.names.has(to)) this.change(to, {})
    this.changedIn(from)
    this.changedIn(to)
    for (const [path, number] of Array.from(this.names)) {
      if (path !== from && !path.startsWith(`${from}/`)) continue
      this.names.delete(path)
      this.names.set(to + path.slice(from.length), number)
    }
  }

  // ---- What the volume has to keep ----

  /** When something changed last, as far as the volume has said it. */
  get changedAt(): bigint {
    return this.newest
  }
  /** That is the time of the very last change. Otherwise it was made at that time or later. */
  get isTimeKnown(): boolean {
    return this.isNewestSaid
  }
  /** The contents of each file that has some in the volume. Whoever writes to a file makes new ones, whatever they are. */
  contents(): ReadonlyMap<string, Uint8Array> {
    const files = Array.from(
      this.names,
      ([path, number]) => [path, this.nodes.get(number)!] as const,
    )
    return new Map(
      files
        .filter(([, { bytes, hash }]) => bytes.length > 0 && hash === undefined)
        .map(([path, { bytes }]) => [path, bytes]),
    )
  }
  /** What the volume calls the files and directories that have a name. */
  numbers(): readonly number[] {
    return Array.from(this.names.values(), (number) => this.nodes.get(number)!.facts?.number ?? 0)
  }

  /** A mount shows what `earlier` looked like too, and nobody knows which it is. So later times than those may be lost. */
  mayBe(earlier: Model): void {
    if (earlier.lasting < this.lasting) this.lasting = earlier.lasting
    if (earlier.newest >= this.newest) return
    this.newest = earlier.newest
    this.isNewestSaid = false
  }

  /** What the volume says about `path` after the call that this model was copied for. Returns what is wrong with that. */
  learn(path: string, facts: Facts): string | undefined {
    const number = this.numberOf(path)
    const node = this.nodes.get(number)!
    const { numbers } = this.known
    const owner = numbers.get(facts.number) ?? number
    if (owner !== number) return `${path} has number ${facts.number}, which another file had`
    // Nobody has asked yet when the top directory was made.
    const isUnknown = number === TOP_NODE && !node.facts
    const old = isUnknown ? { facts: { ...facts, changed: 0n }, factsFor: node.bytes } : {}
    const wrong = this.wrongIn({ ...node, ...old }, facts, this.touched.get(number))
    this.nodes.set(number, { ...node, facts, factsFor: node.bytes })
    if (facts.changed > this.newest) {
      this.newest = facts.changed
      this.isNewestSaid = true
    }
    if (facts.changed > this.lasting && this.isNamed(number)) this.lasting = facts.changed
    return wrong && `${path || "/"} ${wrong}`
  }
  private wrongIn(
    { facts: old, factsFor, bytes }: Node,
    now: Facts,
    touch: Touch | undefined,
  ): string | undefined {
    const { number, contents } = now
    if (old && old.number !== number) return `had number ${old.number}, and now ${number}`
    if (old && !touch && timesOf(old) !== timesOf(now))
      return `has not changed, and had the times ${timesOf(old)}, and now ${timesOf(now)}`
    if (old && old.contents === contents && Buffer.compare(factsFor!, bytes) !== 0)
      return `has other contents, and still version ${contents}`
    return touch && wrongAfter(touch, old, now, this.before)
  }

  /**
   * A commit had this state or a later one, up to `latest`. Nobody else may ever have the number of a file that is in
   * both. One that is gone by then may never have been in a commit.
   */
  keepNumbers(latest: Model): void {
    const still = new Set(latest.names.values())
    for (const node of this.names.values()) {
      const { facts } = this.nodes.get(node)!
      if (facts && still.has(node)) this.known.numbers.set(facts.number, node)
    }
  }

  /** Whether a mount shows something else than what the volume has said about its files. */
  misses(found: ReadonlyMap<string, Facts>): string | undefined {
    for (const [path, number] of Array.from(this.names).concat([[TOP, TOP_NODE]])) {
      const { facts } = this.nodes.get(number)!
      const now = found.get(path)
      if (!facts || !now) continue
      if (facts.number !== now.number)
        return `${path} had number ${facts.number}, and after a mount ${now.number}`
      if (timesOf(facts) !== timesOf(now))
        return `${path || "/"} had the times ${timesOf(facts)}, and after a mount ${timesOf(now)}`
    }
    return undefined
  }

  // ---- What the page has heard may be missing ----

  /** A mount has found these pages there. Returns the blocks in which no mount before has found the same page. */
  foundIn(places: readonly Place[]): readonly number[] {
    return places.flatMap(({ path, page, block }) => {
      const number = this.numberOf(path)
      const node = this.nodes.get(number)!
      if (node.blocks?.get(page) === block) return []
      this.nodes.set(number, { ...node, blocks: new Map(node.blocks).set(page, block) })
      return [block]
    })
  }
  private blocksOf(path: string, isLeft: (page: number) => boolean): Node["blocks"] {
    const { blocks } = this.nodes.get(this.numberOf(path))!
    return blocks && new Map(Array.from(blocks).filter(([page]) => isLeft(page)))
  }
  /** What some program can still get at. */
  private reachable(): readonly (readonly [number, Node])[] {
    const numbers = new Set(this.names.values())
    if (this.kept !== 0) numbers.add(this.kept)
    return Array.from(numbers, (number) => [number, this.nodes.get(number)!] as const)
  }
  /** What the page has heard of its blocks. */
  doubts(disk: Disk): readonly Loss[] {
    return this.reachable().flatMap(([, node]) => doubtsOf(node, disk))
  }
  /** The files with such blocks, and since when changes may be missing. */
  toldOf(disk: Disk): readonly (readonly [path: string, told: number])[] {
    return Array.from(this.names).flatMap(([path, number]) => {
      const told = doubtsOf(this.nodes.get(number)!, disk).at(-1)?.told
      return told === undefined ? [] : [[path, told] as const]
    })
  }
  /** Nobody asks any more for the contents of files that lack some. */
  giveUp(disk: Disk): void {
    for (const [number, node] of this.reachable())
      if (hasGone(doubtsOf(node, disk))) this.nodes.set(number, { ...node, isHurt: true })
  }

  /** Whether all these pages of a file are gone with what the page has heard of. */
  mayLack(path: string, pages: readonly number[], disk: Disk): boolean {
    const blocks = this.nodes.get(this.names.get(path) ?? 0)?.blocks
    return pages.length > 0 && pages.every((page) => disk.doubtOf(blocks?.get(page) ?? 0)?.isGone)
  }
  /** What a mount shows that lacks this, or nothing when some of it has to be there. `heard`: what the page must have heard of. */
  pictureWithout(lacking: Lacking, disk: Disk, heard = lacking): string | undefined {
    const mayBe = Array.from(heard).every(([path, pages]) => this.mayLack(path, pages, disk))
    return mayBe ? this.picture(lacking) : undefined
  }
  /** A mount shows this page, and the disk has never had it. Returns what it would have. */
  withoutPage(path: string, page: number): Uint8Array {
    const number = this.numberOf(path)
    const node = this.nodes.get(number)!
    this.nodes.set(number, { ...node, isHurt: true })
    const bytes = new Uint8Array(BLOCK)
    bytes.set(node.bytes.subarray(page * BLOCK, (page + 1) * BLOCK))
    return bytes
  }

  /** Everything a program can see, in one text. */
  picture(lacking = NOTHING_LACKS): string {
    const links = new Map<number, number>()
    for (const number of this.names.values()) links.set(number, (links.get(number) ?? 0) + 1)
    const entries = Array.from(this.names, ([path, number]): Entry => {
      const { type, mode, bytes: all, target, hash } = this.nodes.get(number)!
      const elsewhere = hash === undefined ? undefined : { hash, size: all.length }
      const lacks = lacking.get(path)
      const bytes = lacks ? withoutPages(all, lacks) : all
      return { path, type, mode, bytes, target, elsewhere, lacks, links: links.get(number)! }
    })
    return pictureOf(entries.map(canonicalEntry))
  }
}
