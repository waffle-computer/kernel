/** An in-memory file tree. Every operation is a function call that answers at once. */
import { EEXIST, EINVAL, EISDIR, ELOOP, ENOENT, ENOTDIR, ENOTEMPTY, EPERM } from "../../packages/waffle/kernel/core-ts/abi/wire.ts"

export enum Kind {
  FILE,
  DIR,
  SYMLINK,
  NULL,
  ZERO,
  FULL,
  RANDOM,
  TTY,
}
const MAX_LINKS = 40
const MIN_FILE_BYTES = 256
const EMPTY = new Uint8Array(0)
export const now = (): number => performance.timeOrigin + performance.now()

let nextIno = 1

export class Inode {
  readonly ino = nextIno++
  nlink = 1
  size = 0
  /** File contents. Longer than `size` when the file has room to grow. */
  data: Uint8Array = EMPTY
  /** Raised by every change of contents, so a compiled program knows whether it is current. */
  version = 0
  target = ""
  entries: Map<string, Inode> | undefined
  parent: Inode | undefined
  atimeMs: number
  mtimeMs: number
  ctimeMs: number
  constructor(readonly kind: Kind, public mode: number) {
    this.atimeMs = this.mtimeMs = this.ctimeMs = now()
  }

  reserve(size: number): void {
    if (size <= this.data.length) return
    const grown = new Uint8Array(Math.max(size, MIN_FILE_BYTES, this.data.length * 2))
    grown.set(this.data.subarray(0, this.size))
    this.data = grown
  }
  readAt(at: number, into: Uint8Array): number {
    const n = Math.min(into.length, this.size - at)
    if (n <= 0) return 0
    into.set(this.data.subarray(at, at + n))
    return n
  }
  writeAt(at: number, from: Uint8Array): number {
    const end = at + from.length
    this.reserve(end)
    if (at > this.size) this.data.fill(0, this.size, at)
    this.data.set(from, at)
    if (end > this.size) this.size = end
    this.touch()
    return from.length
  }
  truncate(size: number): void {
    if (size === 0) this.data = EMPTY
    else if (size > this.size) {
      this.reserve(size)
      this.data.fill(0, this.size, size)
    }
    this.size = size
    this.touch()
  }
  touch(): void {
    this.version++
    this.mtimeMs = this.ctimeMs = now()
  }
}

export class Tree {
  readonly root = new Inode(Kind.DIR, 0o755)
  /** The last name of the path that `parentOf` walked. */
  last = ""

  constructor() {
    this.root.entries = new Map()
    this.root.parent = this.root
    this.root.nlink = 2
  }

  /** The inode at `path`, or a negative errno. */
  walk(base: Inode, path: string, follow: boolean, links = 0): Inode | number {
    if (path.length === 0) return -ENOENT
    let at = 0
    let here = base
    if (path.charCodeAt(0) === SLASH) here = this.root
    for (;;) {
      while (path.charCodeAt(at) === SLASH) at++
      if (at >= path.length) return here
      let end = path.indexOf("/", at)
      if (end < 0) end = path.length
      if (!here.entries) return -ENOTDIR
      const next = child(here, path.slice(at, end))
      if (!next) return -ENOENT
      at = end
      if (next.kind !== Kind.SYMLINK || (end >= path.length && !follow)) {
        here = next
        // A trailing slash asks for a directory.
        if (end < path.length && !here.entries) return -ENOTDIR
        continue
      }
      if (links++ >= MAX_LINKS) return -ELOOP
      const reached = this.walk(here, next.target, true, links)
      if (typeof reached === "number") return reached
      here = reached
    }
  }

  /** The directory that holds the last name of `path`. The name is left in `last`. */
  parentOf(base: Inode, path: string): Inode | number {
    let end = path.length
    while (end > 1 && path.charCodeAt(end - 1) === SLASH) end--
    if (end === 0) return -ENOENT
    const cut = path.lastIndexOf("/", end - 1)
    this.last = path.slice(cut + 1, end)
    if (cut < 0) return base
    const dir = this.walk(base, path.slice(0, cut + 1), true)
    if (typeof dir === "number") return dir
    return dir.entries ? dir : -ENOTDIR
  }

  link(dir: Inode, name: string, node: Inode): void {
    dir.entries!.set(name, node)
    if (node.kind === Kind.DIR) {
      node.parent = dir
      dir.nlink++
    }
    dir.touch()
  }
  unlink(dir: Inode, name: string, node: Inode): void {
    dir.entries!.delete(name)
    node.nlink--
    node.ctimeMs = now()
    if (node.kind === Kind.DIR) {
      dir.nlink--
      node.nlink = 0
    }
    dir.touch()
  }

  create(dir: Inode, name: string, kind: Kind, mode: number): Inode {
    const node = new Inode(kind, mode)
    if (kind === Kind.DIR) {
      node.entries = new Map()
      node.nlink = 2
    }
    this.link(dir, name, node)
    return node
  }

  mkdir(base: Inode, path: string, mode: number): number {
    const dir = this.parentOf(base, path)
    if (typeof dir === "number") return dir
    const name = this.last
    if (isDots(name) || child(dir, name)) return -EEXIST
    this.create(dir, name, Kind.DIR, mode)
    return 0
  }
  rmdir(base: Inode, path: string): number {
    const dir = this.parentOf(base, path)
    if (typeof dir === "number") return dir
    const name = this.last
    if (name === ".") return -EINVAL
    const node = child(dir, name)
    if (!node) return -ENOENT
    if (!node.entries) return -ENOTDIR
    if (node.entries.size > 0) return -ENOTEMPTY
    this.unlink(dir, name, node)
    return 0
  }
  remove(base: Inode, path: string): number {
    const dir = this.parentOf(base, path)
    if (typeof dir === "number") return dir
    const name = this.last
    const node = child(dir, name)
    if (!node) return -ENOENT
    if (node.entries) return -EISDIR
    this.unlink(dir, name, node)
    return 0
  }
  rename(fromBase: Inode, from: string, toBase: Inode, to: string): number {
    const fromDir = this.parentOf(fromBase, from)
    if (typeof fromDir === "number") return fromDir
    const fromName = this.last
    const node = child(fromDir, fromName)
    if (!node) return -ENOENT
    const toDir = this.parentOf(toBase, to)
    if (typeof toDir === "number") return toDir
    const toName = this.last
    if (isDots(fromName) || isDots(toName)) return -EINVAL
    if (node.entries && inside(toDir, node)) return -EINVAL
    const old = child(toDir, toName)
    if (old === node) return 0
    if (old) {
      if (node.entries && !old.entries) return -ENOTDIR
      if (!node.entries && old.entries) return -EISDIR
      if (old.entries && old.entries.size > 0) return -ENOTEMPTY
      this.unlink(toDir, toName, old)
    }
    fromDir.entries!.delete(fromName)
    if (node.entries) fromDir.nlink--
    fromDir.touch()
    this.link(toDir, toName, node)
    return 0
  }
  hardLink(node: Inode, base: Inode, path: string): number {
    if (node.entries) return -EPERM
    const dir = this.parentOf(base, path)
    if (typeof dir === "number") return dir
    if (child(dir, this.last)) return -EEXIST
    node.nlink++
    this.link(dir, this.last, node)
    return 0
  }
  symlink(target: string, base: Inode, path: string): number {
    const dir = this.parentOf(base, path)
    if (typeof dir === "number") return dir
    if (child(dir, this.last)) return -EEXIST
    const node = this.create(dir, this.last, Kind.SYMLINK, 0o777)
    node.target = target
    node.size = target.length
    return 0
  }

  /** The absolute path of a directory, or ENOENT when it was removed. */
  pathOf(dir: Inode): string | number {
    let path = ""
    for (let at = dir; at !== this.root; at = at.parent!) {
      if (at.nlink === 0) return -ENOENT
      path = `/${nameIn(at.parent!, at)}${path}`
    }
    return path || "/"
  }

  /** For the host: create a file and the directories above it. */
  install(path: string, bytes: Uint8Array, mode = 0o644): Inode {
    this.makeDirs(path.slice(0, path.lastIndexOf("/")))
    const dir = this.parentOf(this.root, path) as Inode
    const node = child(dir, this.last) ?? this.create(dir, this.last, Kind.FILE, mode)
    node.data = bytes
    node.size = bytes.length
    node.touch()
    return node
  }
  makeDirs(path: string): void {
    for (let end = path.indexOf("/", 1); end > 0; end = path.indexOf("/", end + 1)) this.mkdir(this.root, path.slice(0, end), 0o755)
    if (path.length > 1) this.mkdir(this.root, path, 0o755)
  }
  device(path: string, kind: Kind): Inode {
    this.makeDirs(path.slice(0, path.lastIndexOf("/")))
    const dir = this.parentOf(this.root, path) as Inode
    return this.create(dir, this.last, kind, 0o666)
  }
}

const SLASH = 47
const isDots = (name: string): boolean => name === "." || name === ".."
function child(dir: Inode, name: string): Inode | undefined {
  if (name === ".") return dir
  if (name === "..") return dir.parent
  return dir.entries!.get(name)
}
function nameIn(dir: Inode, node: Inode): string {
  for (const [name, entry] of dir.entries!) if (entry === node) return name
  return ""
}
function inside(dir: Inode, ancestor: Inode): boolean {
  for (let at = dir; ; at = at.parent!) {
    if (at === ancestor) return true
    if (at === at.parent) return false
  }
}
