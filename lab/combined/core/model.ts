/**
 * What the calls must do, said once more with ordinary objects: no tables, no lock, no numbers for rows. The random test
 * compares every answer of the kernel with this. It knows nothing of how the kernel keeps its data, so it can judge any
 * other version of it too.
 */
import { Access, accessOf, EACCES, EBADF, EINVAL, EISDIR, ENAMETOOLONG, ENOENT, ENOTDIR, ENXIO, EPERM, FdFlag, Open } from "../../../packages/waffle/kernel/abi/wire.ts"
import { Errno as StoreErrno, FileType } from "../../../packages/waffle/kernel/tables/files.ts"
import { Device, DupFlag, FOLLOW, NO_DISPATCH, STAT_BYTES } from "../../../packages/waffle/kernel/abi/file-calls.ts"
import { Disposition, MaskChange } from "../../../packages/waffle/kernel/tables/process.ts"
import { Errno, MAX_FDS, MAX_SIGNAL, Signal } from "../../../packages/waffle/kernel/tables/layout.ts"
import { LONGEST_PATH, ModeFlag } from "../../../packages/waffle/kernel/tables/store.ts"
import { GONE } from "../../../packages/waffle/kernel/abi/calls.ts"
import { Making, type Order } from "../../../packages/waffle/kernel/core/making.ts"

const { BUSY, EXIST, LOOP, NOTEMPTY } = StoreErrno
const { MFILE } = Errno
const AT_CWD = -2
const LONGEST_NAME = 255
const LINKS_MOST = 40
export const NS_PER_MS = 1_000_000n
/** A program's mask has signal 34 here. The C library sends it for `pthread_cancel`. */
const CANCEL_BIT = 33n
const May = { READ: 4, WRITE: 2, SEARCH: 1 } as const
const DISCARDED = [Signal.CHLD, Signal.CONT, Signal.STOP, Signal.TSTP, Signal.TTIN, Signal.TTOU, Signal.URG, Signal.WINCH]

export interface Node {
  readonly type: number
  mode: number
  uid: number
  gid: number
  nlink: number
  size: number
  /** Which pages of its contents there are, by their index. The others are holes. */
  readonly pages: Set<number>
  /** In nanoseconds since 1970. */
  atime: bigint
  mtime: bigint
  ctime: bigint
  /** Of a directory. */
  readonly names: Map<string, Node>
  parent: Node | undefined
  /** What a link says, or a device's number. */
  readonly text: string
  readonly rdev: number
  /** What stands for the contents of a program of the system image, until it gets some of its own. */
  source: Int32Array | undefined
  /** A `ModeFlag`, or 0. That of a program of the system image goes when somebody writes to the file. */
  flag: number
}
const PAGE = 4096
/** The bytes from `from` to `to` are there. */
function addPages(node: Node, from: number, to: number): Node {
  for (let page = Math.floor(from / PAGE); page * PAGE < to; page++) node.pages.add(page)
  return node
}
/** All bytes of a file are there. */
const withPages = (node: Node): Node => (node.type === FileType.FILE ? addPages(node, 0, node.size) : node)
export interface Description { readonly node: Node; readonly access: number; readonly isPathOnly: boolean; readonly appends: boolean; position: number }
export interface Person { readonly uid: number; readonly gid: number }
export interface Process extends Person {
  cwd: Node
  umask: number
  limit: number
  readonly fds: ({ readonly file: Description; readonly cloexec: boolean } | undefined)[]
  readonly caught: Set<number>
  readonly ignored: Set<number>
  blocked: Set<number>
  readonly pending: Set<number>
  /** The signal that ends it. */
  end: number
}
const SYSTEM: Person = { uid: 0, gid: 0 }
/** The last name of a path, in its directory. */
interface Leaf { readonly directory: Node; readonly name: string; readonly hasSlash: boolean }
type Failed = number
const failed = (result: unknown): result is Failed => typeof result === "number"

export class Model {
  readonly root: Node
  /** Of the last change. No two have the same, even within one millisecond of `now`. */
  private time: bigint
  /** With `isRepaired`, file calls and signal dispositions follow the corrected Linux behaviour. */
  constructor(private readonly now: () => number, public isRepaired = false) {
    this.time = BigInt(now()) * NS_PER_MS
    this.root = this.node(FileType.DIR, 0o755, SYSTEM)
    this.root.parent = this.root
  }
  /** Something changes now. One call is one change, however many files it is about. */
  private change(): void {
    const now = BigInt(this.now()) * NS_PER_MS
    this.time = now > this.time ? now : this.time + 1n
  }
  newProcess({ uid, gid }: Person): Process {
    const open = this.walk(this.root, "/open", true, { person: SYSTEM, links: 0 })
    const cwd = failed(open) || open.type !== FileType.DIR ? this.root : open
    return { uid, gid, cwd, umask: 0o22, limit: 0, fds: [], caught: new Set(), ignored: new Set(), blocked: new Set(), pending: new Set(), end: 0 }
  }
  private node(type: number, mode: number, { uid, gid }: Person, more: Partial<Node> = {}): Node {
    const { time } = this
    return { type, mode, uid, gid, nlink: type === FileType.DIR ? 2 : 1, size: 0, pages: new Set(), atime: time, mtime: time, ctime: time, names: new Map(), parent: undefined, text: "", rdev: 0, source: undefined, flag: 0, ...more }
  }
  private touch(node: Node): void {
    node.mtime = node.ctime = this.time
    node.flag = 0
  }

  private rewritten(file: Node): void {
    this.change()
    this.touch(file)
  }

  // ---- Paths ----

  private may({ uid, gid }: Person, node: Node, want: number): boolean {
    if (uid === 0) return true
    let shift = 0
    if (node.gid === gid) shift = 3
    if (node.uid === uid) shift = 6
    return ((node.mode >> shift) & want) === want
  }
  private walk(from: Node, path: string, follow: boolean, way: { readonly person: Person; links: number }): Node | Failed {
    if (path === "") return -ENOENT
    let at = path.startsWith("/") ? this.root : from
    const names = path.split("/")
    const last = names.length - 1
    for (const [i, name] of names.entries()) {
      // Nothing between two slashes, or before the first one. After the last one it says that a directory is meant.
      if (name === "" && i === last && at.type !== FileType.DIR) return -ENOTDIR
      if (name === "") continue
      if (at.type !== FileType.DIR) return -ENOTDIR
      if (!this.may(way.person, at, May.SEARCH)) return -EACCES
      if (name === ".") continue
      if (name === "..") {
        at = at.parent!
        continue
      }
      if (name.length > LONGEST_NAME) return -ENAMETOOLONG
      const child = at.names.get(name)
      if (!child) return -ENOENT
      if (child.type !== FileType.LINK || (!follow && i === last)) {
        at = child
        continue
      }
      if (++way.links > LINKS_MOST) return -LOOP
      const target = this.walk(at, child.text, true, way)
      if (failed(target)) return target
      at = target
    }
    return at
  }
  /** For a new file, a slash behind the name counts before its length, as on Linux. */
  private leaf(from: Node, path: string, way: { readonly person: Person; links: number }, isNewFile = false): Leaf | Failed {
    const leaf = this.wayTo(from, path, way)
    if (failed(leaf)) return leaf
    return isTooLong(leaf) && !(isNewFile && leaf.hasSlash) ? -ENAMETOOLONG : leaf
  }
  /** The name may be longer than one can be. */
  private wayTo(from: Node, path: string, way: { readonly person: Person; links: number }): Leaf | Failed {
    if (path === "") return -ENOENT
    const bare = path.replace(/(?<=.)\/+$/, "")
    const cut = bare.lastIndexOf("/") + 1
    const directory = cut === 0 ? from : this.walk(from, bare.slice(0, cut), true, way)
    if (failed(directory)) return directory
    if (directory.type !== FileType.DIR) return -ENOTDIR
    if (!this.may(way.person, directory, May.SEARCH)) return -EACCES
    return { directory, name: bare.slice(cut), hasSlash: bare.length < path.length }
  }
  private add(person: Person, { directory, name }: Leaf, make: () => Node | Failed): Node | Failed {
    if (directory.nlink === 0) return -ENOENT
    if (!this.may(person, directory, May.WRITE | May.SEARCH)) return -EACCES
    const { time } = this
    this.change()
    const node = make()
    if (failed(node)) {
      this.time = time
      return node
    }
    directory.names.set(name, node)
    if (node.type === FileType.DIR) {
      node.parent = directory
      directory.nlink++
    }
    this.touch(directory)
    return node
  }
  private base(p: Process, dirfd: number, path: string): Node | Failed {
    if (path === "" && this.isRepaired) return -ENOENT
    if (path.startsWith("/")) return this.root
    if (dirfd === AT_CWD) return p.cwd
    return p.fds[dirfd]?.file.node ?? -EBADF
  }

  /** The file that `open` leads to, made or emptied as asked. */
  private opened(person: Person, from: Node, path: string, flags: number, access: number, follow: boolean, mode: number): Node | Failed {
    const [found, isNew] = (flags & Open.CREAT) !== 0 ? this.made(from, path, flags, follow, mode, { person, links: 0 }) : [this.walk(from, path, follow, { person, links: 0 }), false]
    if (failed(found)) return found
    const isPathOnly = (flags & Open.PATH) !== 0
    const isNoDirectory = found.type !== FileType.DIR && (flags & Open.DIRECTORY) !== 0
    if (isNoDirectory && this.isRepaired) return -ENOTDIR
    if (found.type === FileType.LINK && !isPathOnly) return -LOOP
    if (isNoDirectory) return -ENOTDIR
    const changes = !isPathOnly && ((access & Access.WRITE) !== 0 || (flags & Open.TRUNC) !== 0)
    if (found.type === FileType.DIR && changes) return -EISDIR
    const want = ((access & Access.READ) !== 0 ? May.READ : 0) | (changes ? May.WRITE : 0)
    if (!isNew && !isPathOnly && !this.may(person, found, want)) return -EACCES
    // The contents of such a file come before the first change, and that they come is none.
    if (changes) found.source = undefined
    // An empty file gets new times too.
    const isAnew = this.isRepaired && !isNew && found.type === FileType.FILE
    if ((flags & Open.TRUNC) !== 0 && (found.size > 0 || isAnew)) {
      this.change()
      found.size = 0
      found.pages.clear()
      this.touch(found)
    }
    return found
  }
  /** The links that lead from one last name to the next are counted here. TypeScript counts those among the directories of each path by themselves. */
  private made(from: Node, path: string, flags: number, follow: boolean, mode: number, way: { readonly person: Person; links: number }): [Node | Failed, boolean] {
    if ((flags & Open.DIRECTORY) !== 0) return [-EINVAL, false]
    const leaf = this.leaf(from, path, this.isRepaired ? way : { person: way.person, links: 0 }, this.isRepaired)
    if (failed(leaf)) return [leaf, false]
    const isNoName = ["", ".", ".."].includes(leaf.name)
    if (isNoName && this.isRepaired && (flags & Open.EXCL) !== 0) return [-EXIST, false]
    if (isNoName || leaf.hasSlash) return [-EISDIR, false]
    const there = leaf.directory.names.get(leaf.name)
    const permissions = this.isRepaired ? 0o7777 : 0o777
    if (!there) return [this.add(way.person, leaf, () => this.node(FileType.FILE, mode & permissions, way.person)), true]
    if ((flags & Open.EXCL) !== 0) return [-EXIST, false]
    if (there.type === FileType.DIR) return [-EISDIR, false]
    if (there.type !== FileType.LINK || !follow) return [there, false]
    return ++way.links > LINKS_MOST ? [-LOOP, false] : this.made(leaf.directory, there.text, flags, follow, mode, way)
  }

  // ---- What a program calls ----

  private readonly ends = (p: Process): number => Math.min(MAX_FDS, p.limit || MAX_FDS)
  private free(p: Process, from: number): number {
    for (let fd = from; fd < this.ends(p); fd++) if (!p.fds[fd]) return fd
    return -MFILE
  }
  /** `open` doesn't make directories. */
  refusesFlags(oflags: number): boolean {
    return this.isRepaired && (oflags & (Open.CREAT | Open.DIRECTORY | Open.PATH)) === (Open.CREAT | Open.DIRECTORY)
  }
  open(p: Process, dirfd: number, path: string, dirflags: number, oflags: number, rights: number, fdflags: number, mode: number): number {
    if (this.refusesFlags(oflags)) return -EINVAL
    if (path === "") return -ENOENT
    if (path.length > LONGEST_PATH) return -ENAMETOOLONG
    const cloexec = (oflags & Open.CLOEXEC) !== 0
    const isPathOnly = (oflags & Open.PATH) !== 0
    const access = isPathOnly ? 0 : accessOf(rights) | (oflags & Open.WRITE_INTENT ? Access.WRITE : 0)
    if (isPathOnly) oflags &= Open.PATH | Open.DIRECTORY
    const follow = (dirflags & FOLLOW) !== 0
    const from = this.base(p, dirfd, path)
    if (failed(from)) return from
    const fd = this.free(p, 0)
    if (fd < 0) return fd
    const node = this.opened(p, from, path, oflags, access, follow, mode & ~p.umask)
    if (failed(node)) return node
    // Nobody here has a terminal.
    if (node.type === FileType.CHAR && node.rdev === Device.TTY && !isPathOnly) return -ENXIO
    p.fds[fd] = { cloexec, file: { node, access, isPathOnly, appends: !isPathOnly && (fdflags & FdFlag.APPEND) !== 0, position: 0 } }
    return fd
  }
  /** The file, or -errno. */
  stat(p: Process, dirfd: number, path: string, flags: number, size: number): Node | Failed {
    if (size !== STAT_BYTES) return -EINVAL
    if (path === "") return -ENOENT
    if (path.length > LONGEST_PATH) return -ENAMETOOLONG
    const follow = (flags & FOLLOW) !== 0
    const from = this.base(p, dirfd, path)
    if (failed(from)) return from
    return this.walk(from, path, follow, { person: p, links: 0 })
  }
  dup(p: Process, fd: number, target: number, flags: number): number {
    const there = p.fds[fd]
    const exact = (flags & DupFlag.EXACT) !== 0
    if (!there) return -EBADF
    if (target < 0 || target >= this.ends(p)) return exact ? -EBADF : -EINVAL
    if (exact && target === fd) return -EINVAL
    const to = exact ? target : this.free(p, target)
    if (to >= 0) p.fds[to] = { file: there.file, cloexec: (flags & DupFlag.CLOEXEC) !== 0 }
    return to
  }
  close(p: Process, fd: number): number {
    if (!p.fds[fd]) return EBADF
    p.fds[fd] = undefined
    return 0
  }
  /** The mask as the program has it, and the result. `set` is undefined when the program gives none. */
  mask(p: Process, how: number, set: bigint | undefined): number {
    const change = how & ~NO_DISPATCH
    if (set === undefined) return 0
    if (change < MaskChange.Block || change > MaskChange.Set) return -EINVAL
    const wanted = signalsIn(set)
    if (change === MaskChange.Set) p.blocked = wanted
    for (const signal of wanted) {
      if (change === MaskChange.Block) p.blocked.add(signal)
      if (change === MaskChange.Unblock) p.blocked.delete(signal)
    }
    p.blocked.delete(Signal.KILL)
    p.blocked.delete(Signal.STOP)
    this.settle(p)
    return p.end === 0 ? 0 : GONE
  }
  maskOf(p: Process): bigint {
    return Array.from(p.blocked).reduce((bits, signal) => bits | (1n << (signal === Signal.CANCEL ? CANCEL_BIT : BigInt(signal - 1))), 0n)
  }

  write(p: Process, fd: number, size: number): number {
    const file = p.fds[fd]?.file
    if (!file || file.isPathOnly || (file.access & Access.WRITE) === 0) return -EBADF
    const { node } = file
    if (node.type === FileType.CHAR) return size
    if (size === 0) return 0
    const from = file.appends ? node.size : file.position
    file.position = from + size
    addPages(node, from, file.position)
    node.size = Math.max(node.size, file.position)
    this.rewritten(node)
    return size
  }
  mkdir(p: Process, dirfd: number, path: string, mode: number): number {
    return this.adding(p, dirfd, path, () => this.node(FileType.DIR, mode & ~p.umask & 0o1777, p), true)
  }
  symlinkAt(p: Process, text: string, path: string): number {
    return this.adding(p, AT_CWD, path, () => this.node(FileType.LINK, 0o777, p, { text, size: text.length }))
  }
  private adding(p: Process, dirfd: number, path: string, make: () => Node | Failed, isDirectory = false): number {
    const from = this.base(p, dirfd, path)
    return failed(from) ? from : this.addAt(p, from, path, make, isDirectory)
  }
  private addAt(person: Person, from: Node, path: string, make: () => Node | Failed, isDirectory = false): number {
    const leaf = this.placeFor(person, from, path, isDirectory)
    if (failed(leaf)) return leaf
    const made = this.add(person, leaf, make)
    return failed(made) ? made : 0
  }
  /** Where `path` leads, if a new name can be there. */
  private placeFor(person: Person, from: Node, path: string, isDirectory = false): Leaf | Failed {
    const leaf = this.leaf(from, path, { person, links: 0 })
    if (failed(leaf)) return leaf
    if (["", ".", ".."].includes(leaf.name) || leaf.directory.names.has(leaf.name)) return -EXIST
    // Only a directory gets a name with a slash behind it.
    return leaf.hasSlash && !isDirectory ? -ENOENT : leaf
  }
  link(p: Process, dirfd: number, path: string, to: string): number {
    const from = this.base(p, dirfd, path)
    if (failed(from)) return from
    const node = this.walk(from, path, false, { person: p, links: 0 })
    if (failed(node)) return node
    const start = this.base(p, AT_CWD, to)
    if (failed(start)) return start
    const leaf = this.placeFor(p, start, to)
    if (failed(leaf)) return leaf
    // As on Linux: first whether the file may have another name, and then whether the directory takes one.
    if (!this.mayNameAgain(p, node)) return -EPERM
    const made = this.add(p, leaf, () => (node.type === FileType.DIR ? -EPERM : node))
    if (failed(made)) return made
    node.nlink++
    node.ctime = this.time
    return 0
  }
  private mayNameAgain(person: Person, node: Node): boolean {
    if (person.uid === 0 || person.uid === node.uid) return true
    const runsAsOwner = (node.mode & 0o4000) !== 0 || (node.mode & 0o2010) === 0o2010
    return node.type === FileType.FILE && !runsAsOwner && this.may(person, node, May.READ | May.WRITE)
  }
  remove(p: Process, dirfd: number, path: string, directory: boolean): number {
    const from = this.base(p, dirfd, path)
    if (failed(from)) return from
    const leaf = this.leaf(from, path, { person: p, links: 0 })
    if (failed(leaf)) return leaf
    const kept: Readonly<Record<string, number>> = { "": -BUSY, ".": -EINVAL, "..": -NOTEMPTY }
    if (leaf.name in kept) return directory ? kept[leaf.name]! : -EISDIR
    const node = leaf.directory.names.get(leaf.name)
    if (!node) return -ENOENT
    const isDirectory = node.type === FileType.DIR
    // Only a directory has such a name, and this call removes none.
    if (this.isRepaired && leaf.hasSlash && !directory) return isDirectory ? -EISDIR : -ENOTDIR
    if (!this.may(p, leaf.directory, May.WRITE | May.SEARCH)) return -EACCES
    if (isDirectory !== directory) return isDirectory ? -EISDIR : -ENOTDIR
    if (node.names.size > 0) return -NOTEMPTY
    this.change()
    leaf.directory.names.delete(leaf.name)
    this.lost(leaf.directory, node)
    this.touch(leaf.directory)
    return 0
  }
  /** `directory` lost a name of `node`. */
  private lost(directory: Node, node: Node): void {
    if (node.type === FileType.DIR) {
      node.nlink = 0
      directory.nlink--
    } else node.nlink--
    node.ctime = this.time
  }
  rename(p: Process, dirfd: number, path: string, to: string): number {
    const [from, target] = [this.base(p, dirfd, path), this.base(p, AT_CWD, to)]
    if (failed(from)) return from
    const old = this.isRepaired ? this.wayTo(from, path, { person: p, links: 0 }) : this.leaf(from, path, { person: p, links: 0 })
    if (failed(old)) return old
    if (failed(target)) return target
    // As on Linux, the way to both names comes before the names.
    const next = this.isRepaired ? this.wayTo(target, to, { person: p, links: 0 }) : this.leaf(target, to, { person: p, links: 0 })
    if (failed(next)) return next
    if ([old.name, next.name].some((name) => ["", ".", ".."].includes(name))) return -BUSY
    if (isTooLong(old)) return -ENAMETOOLONG
    const node = old.directory.names.get(old.name)
    if (!node) return -ENOENT
    if (isTooLong(next)) return -ENAMETOOLONG
    const isDirectory = node.type === FileType.DIR
    const over = next.directory.names.get(next.name)
    const refused = this.isRepaired ? this.refusesMove(p, old, next, node, over) : this.refusesMoveInTypeScript(p, old, next, node, over)
    if (refused !== undefined) return refused
    this.change()
    old.directory.names.delete(old.name)
    next.directory.names.delete(next.name)
    next.directory.names.set(next.name, node)
    node.ctime = this.time
    if (isDirectory && old.directory !== next.directory) {
      node.parent = next.directory
      old.directory.nlink--
      next.directory.nlink++
    }
    this.touch(old.directory)
    this.touch(next.directory)
    if (over) this.lost(next.directory, over)
    return 0
  }
  /** What Linux asks before a move, in its order. No name has the sticky bit above it here. 0 when nothing has to be done. */
  private refusesMove(p: Process, old: Leaf, next: Leaf, node: Node, over: Node | undefined): number | undefined {
    const isDirectory = node.type === FileType.DIR
    if (next.directory.nlink === 0) return -ENOENT
    if (isDirectory && this.isWithin(next.directory, node)) return -EINVAL
    if (over?.type === FileType.DIR && this.isWithin(old.directory, over)) return -NOTEMPTY
    if ((old.hasSlash || next.hasSlash) && !isDirectory) return -ENOTDIR
    if (over === node) return 0
    if (![old, next].every(({ directory }) => this.may(p, directory, May.WRITE | May.SEARCH))) return -EACCES
    const overIsDirectory = over?.type === FileType.DIR
    if (over && overIsDirectory !== isDirectory) return overIsDirectory ? -EISDIR : -ENOTDIR
    // A directory changes itself when it gets another one above it.
    if (isDirectory && old.directory !== next.directory && !this.may(p, node, May.WRITE)) return -EACCES
    return over && over.names.size > 0 ? -NOTEMPTY : undefined
  }
  private refusesMoveInTypeScript(p: Process, old: Leaf, next: Leaf, node: Node, over: Node | undefined): number | undefined {
    const isDirectory = node.type === FileType.DIR
    if (isDirectory && this.isWithin(next.directory, node)) return -EINVAL
    if (over === node) return 0
    const overIsDirectory = over?.type === FileType.DIR
    if (over && overIsDirectory !== isDirectory) return overIsDirectory ? -EISDIR : -ENOTDIR
    if (over && over.names.size > 0) return -NOTEMPTY
    if (!this.may(p, old.directory, May.WRITE | May.SEARCH)) return -EACCES
    if (next.directory.nlink === 0) return -ENOENT
    return this.may(p, next.directory, May.WRITE | May.SEARCH) ? undefined : -EACCES
  }
  private isWithin(place: Node, directory: Node): boolean {
    for (let at = place; at !== this.root; at = at.parent!) if (at === directory) return true
    return false
  }
  chmodAt(p: Process, dirfd: number, path: string, mode: number): number {
    const from = this.base(p, dirfd, path)
    return failed(from) ? from : this.setMode(p, from, path, mode)
  }
  private setMode(person: Person, from: Node, path: string, mode: number): number {
    const node = this.walk(from, path, true, { person, links: 0 })
    if (failed(node)) return node
    if (person.uid !== 0 && person.uid !== node.uid) return -EPERM
    this.change()
    node.mode = mode
    node.ctime = this.time
    return 0
  }
  umask(p: Process, mask: number): number {
    const old = p.umask
    p.umask = mask
    return old
  }
  chdir(p: Process, path: string): number {
    if (path === "") return -ENOENT
    const node = this.walk(p.cwd, path, true, { person: p, links: 0 })
    if (failed(node)) return node
    if (node.type !== FileType.DIR) return -ENOTDIR
    if (!this.may(p, node, May.SEARCH)) return -EACCES
    p.cwd = node
    return 0
  }

  // ---- Signals ----

  /** `p` sends itself a signal. */
  raise(p: Process, signal: number): number {
    const isCaught = p.caught.has(signal)
    const isBlocked = p.blocked.has(signal) && signal !== Signal.KILL
    const isDropped = p.ignored.has(signal) || (!isCaught && DISCARDED.includes(signal))
    if (isDropped && !isBlocked) return 0
    if (isCaught || isBlocked) p.pending.add(signal)
    else p.end = signal
    this.settle(p)
    return 0
  }
  /** Pending signals that nothing holds back any more end the process, or go. */
  private settle(p: Process): void {
    for (const signal of Array.from(p.pending).toSorted((a, b) => b - a)) {
      if (p.blocked.has(signal) || p.caught.has(signal)) continue
      p.pending.delete(signal)
      if (!p.ignored.has(signal) && !DISCARDED.includes(signal)) p.end = signal
    }
  }
  dispose(p: Process, signal: number, how: Disposition): number {
    if (signal < 1 || signal > MAX_SIGNAL || signal === Signal.KILL || signal === Signal.STOP) return -EINVAL
    p.caught.delete(signal)
    p.ignored.delete(signal)
    if (how === Disposition.Handle) p.caught.add(signal)
    if (how === Disposition.Ignore) p.ignored.add(signal)
    // Changing the action to ignore drops an already pending signal even while it is blocked.
    const discarded = how === Disposition.Ignore || (how === Disposition.Default && DISCARDED.includes(signal))
    if (this.isRepaired && discarded) p.pending.delete(signal)
    this.settle(p)
    return p.end === 0 ? 0 : GONE
  }

  // ---- What the page makes when a system begins ----

  /** Makes one thing of a list, see `kernel/core/making.ts`. Answers 0 or a negative errno. */
  make(order: Order): number {
    switch (order.kind) {
      case Making.DIRECTORY: return this.makeDirectories(order.path) || this.giveAttributes(order)
      case Making.ATTRIBUTES: return this.giveAttributes(order)
      case Making.DEVICE: return this.makeNew(order.path, FileType.CHAR, order.mode, { rdev: order.device })
      case Making.LINK: return this.makeNew(order.path, FileType.LINK, 0o777, { text: order.target, size: order.target.length })
      case Making.LATER: return this.makeNew(order.path, FileType.FILE, order.mode, { source: order.source, flag: order.isOfImage ? ModeFlag.OF_IMAGE : 0, size: order.size })
      case Making.TEXT: return this.makeText(order)
      case Making.MOUNT: throw new Error("the model has one volume")
    }
  }
  private readonly asRoot = () => ({ person: SYSTEM, links: 0 })
  /**
   * Each directory that is missing belongs to whoever has the one above, but right below `/` to root. TypeScript goes on as whoever has
   * the last one, so it may not get far.
   */
  private makeDirectories(path: string): number {
    let above = this.root
    let person: Person = SYSTEM
    for (const [i, name] of path.split("/").entries()) {
      if (name === "") continue
      const part = path.split("/").slice(0, i + 1).join("/")
      const isMissing = !["", ".", ".."].includes(name) && above.type === FileType.DIR && !above.names.has(name)
      const place = isMissing ? this.leaf(this.root, part, { person, links: 0 }) : undefined
      if (place !== undefined && failed(place)) return place
      const owner = this.isRepaired && above !== this.root ? above : person
      const made = place ? this.add(person, place, () => this.node(FileType.DIR, 0o755, owner)) : above
      if (failed(made)) return made
      const next = this.walk(this.root, part, true, { person, links: 0 })
      if (failed(next)) return next
      above = next
      if (!this.isRepaired) person = { uid: next.uid, gid: next.gid }
    }
    return 0
  }
  /** Nothing changes when the file has all of it. */
  private giveAttributes({ path, owner, mode }: Extract<Order, { kind: typeof Making.DIRECTORY | typeof Making.ATTRIBUTES }>): number {
    const node = this.walk(this.root, path, true, this.asRoot())
    if (failed(node)) return node
    const isOther = owner !== undefined && owner.uid !== node.uid
    const changes = mode !== undefined && mode !== node.mode
    if (!isOther && !changes) return 0
    this.change()
    if (isOther) Object.assign(node, owner)
    if (changes) node.mode = mode
    node.ctime = this.time
    return 0
  }
  /** What is there stays. */
  private makeNew(path: string, type: number, mode: number, more: Partial<Node>): number {
    const leaf = this.leaf(this.root, path, this.asRoot())
    if (failed(leaf)) return leaf
    if (leaf.directory.names.has(leaf.name)) return 0
    const made = this.add(SYSTEM, leaf, () => withPages(this.node(type, mode, leaf.directory, more)))
    return failed(made) ? made : 0
  }
  private makeText({ path, mode, bytes: { length: size }, replaces }: Extract<Order, { kind: typeof Making.TEXT }>): number {
    const there = this.walk(this.root, path, false, this.asRoot())
    if (there === -ENOENT) return this.makeNew(path, FileType.FILE, mode, { size })
    if (failed(there)) return there
    if (!replaces) return 0
    const file = this.walk(this.root, path, true, this.asRoot())
    if (failed(file)) return file
    if (file.type === FileType.DIR) return -EISDIR
    if (file.type !== FileType.FILE) return 0
    file.size = size
    file.source = undefined
    file.pages.clear()
    withPages(file)
    this.rewritten(file)
    return 0
  }
}

const isTooLong = ({ name }: Leaf): boolean => name.length > LONGEST_NAME
function signalsIn(set: bigint): Set<number> {
  const signals = new Set(Array.from({ length: MAX_SIGNAL }, (_, i) => i + 1).filter((signal) => ((set >> BigInt(signal - 1)) & 1n) !== 0n))
  return ((set >> CANCEL_BIT) & 1n) !== 0n ? signals.add(Signal.CANCEL) : signals
}
