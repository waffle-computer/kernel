import { DirSink, Errno, FileType, LockKind, OpenFlag, ROOT_INO, Stat, Store, Time } from "./store.ts"
import { nsOf, putNs, TIME_NOW } from "./time.ts"

/** Told of each change, after it is made. A log turns these into records. */
export interface Changes {
  /** Attributes or size of `node` changed. */
  node(node: Node): void
  /** `parent` now maps `name` to `node`, or to nothing. */
  entry(parent: Node, name: string, node: Node | undefined): void
  /** Bytes from `start` to `end` of a file changed. */
  data(node: Node, start: number, end: number): void
}

export interface Node {
  readonly ino: number
  readonly type: number
  mode: number
  uid: number
  gid: number
  nlink: number
  size: number
  atime: number
  mtime: number
  ctime: number
  bytes: Uint8Array<ArrayBuffer>
  /** Directory only. */
  readonly entries: Map<string, Entry> | undefined
  /** Directory only: entries in cookie order. Removed ones are dropped lazily. */
  order: Entry[]
  nextCookie: number
  parent: Node | undefined
  target: string
  opens: number
  lockShared: number
  lockHolder: number
}
interface Entry {
  readonly name: string
  readonly cookie: number
  node: Node
  live: boolean
}
interface Handle {
  readonly node: Node
  readonly flags: number
  lock: number
}

const NO_BYTES = new Uint8Array(0)
const LOOP_MAX = 40

/** Option 4: plain objects in one Worker. Every call runs to its end, so nothing sees half of one. */
export class TreeStore implements Store {
  readonly nodes = new Map<number, Node>()
  private readonly handles: (Handle | undefined)[] = []
  private readonly free: number[] = []
  private nextIno = ROOT_INO
  readonly root: Node
  changes: Changes | undefined
  now: () => number = Date.now
  onSync: () => number = () => 0
  /** The last component of the path that `parentOf` walked. */
  private leaf = ""
  private failed = 0

  constructor() {
    this.root = this.create(FileType.DIR, 0o755)
    this.root.nlink = 2
    this.root.parent = this.root
  }

  create(type: number, mode: number, ino = this.nextIno): Node {
    const now = this.now()
    const node: Node = {
      ino, type, mode, uid: 0, gid: 0, nlink: 1, size: 0, atime: now, mtime: now, ctime: now, bytes: NO_BYTES,
      entries: type === FileType.DIR ? new Map() : undefined,
      order: [], nextCookie: 3, parent: undefined, target: "", opens: 0, lockShared: 0, lockHolder: 0,
    }
    this.nodes.set(ino, node)
    if (ino >= this.nextIno) this.nextIno = ino + 1
    return node
  }

  attach(parent: Node, name: string, node: Node): void {
    const entry: Entry = { name, cookie: parent.nextCookie++, node, live: true }
    parent.entries!.set(name, entry)
    parent.order.push(entry)
    if (node.type === FileType.DIR) node.parent = parent
  }

  detach(parent: Node, name: string): void {
    const entry = parent.entries!.get(name)
    if (!entry) return
    entry.live = false
    parent.entries!.delete(name)
    if (parent.order.length > 32 && parent.order.length > 2 * parent.entries!.size) {
      parent.order = parent.order.filter((e) => e.live)
    }
  }

  open(dir: number, path: string, flags: number, mode: number): number {
    const node = (flags & OpenFlag.CREAT) !== 0 ? this.openCreating(dir, path, flags, mode, 0) : this.find(dir, path, (flags & OpenFlag.NOFOLLOW) === 0)
    if (!node) return this.failed
    if (node.type === FileType.LINK && (flags & OpenFlag.PATH) === 0) return -Errno.LOOP
    if (node.type !== FileType.DIR && (flags & OpenFlag.DIRECTORY) !== 0) return -Errno.NOTDIR
    if (node.type === FileType.DIR && (flags & (OpenFlag.WRITE | OpenFlag.TRUNC)) !== 0) return -Errno.ISDIR
    if ((flags & OpenFlag.TRUNC) !== 0 && node.size > 0) this.resize(node, 0)
    node.opens++
    const handle: Handle = { node, flags, lock: 0 }
    const slot = this.free.pop() ?? this.handles.length
    this.handles[slot] = handle
    return slot
  }

  private openCreating(dir: number, path: string, flags: number, mode: number, depth: number): Node | undefined {
    if ((flags & OpenFlag.DIRECTORY) !== 0) return this.fail(Errno.INVAL)
    const parent = this.parentOf(dir, path)
    if (!parent) return undefined
    const name = this.leaf
    const old = parent.entries!.get(name)
    if (old) {
      if ((flags & OpenFlag.EXCL) !== 0) return this.fail(Errno.EXIST)
      if (old.node.type === FileType.LINK) return depth >= LOOP_MAX ? this.fail(Errno.LOOP) : this.openCreating(parent.ino, old.node.target, flags, mode, depth + 1)
      if (old.node.type === FileType.DIR) return this.fail(Errno.ISDIR)
      return old.node
    }
    if (name === "" || name === "." || name === "..") return this.fail(Errno.ISDIR)
    return this.add(parent, name, FileType.FILE, mode & 0o777)
  }

  private add(parent: Node, name: string, type: number, mode: number): Node {
    const node = this.create(type, mode)
    if (type === FileType.DIR) {
      node.nlink = 2
      parent.nlink++
    }
    this.attach(parent, name, node)
    parent.mtime = parent.ctime = node.ctime
    this.changes?.node(node)
    this.changes?.entry(parent, name, node)
    return node
  }

  close(handle: number): number {
    const h = this.handles[handle]
    if (!h) return -Errno.BADF
    if (h.lock !== 0) this.flock(handle, LockKind.UNLOCK)
    this.handles[handle] = undefined
    this.free.push(handle)
    h.node.opens--
    this.dropIfUnused(h.node)
    return 0
  }

  private dropIfUnused(node: Node): void {
    if (node.nlink > 0 || node.opens > 0) return
    this.nodes.delete(node.ino)
    node.bytes = NO_BYTES
  }

  read(handle: number, into: Uint8Array, position: number): number {
    const node = this.handles[handle]?.node
    if (!node) return -Errno.BADF
    if (node.type === FileType.DIR) return -Errno.ISDIR
    const n = Math.min(into.length, node.size - position)
    if (n <= 0) return 0
    into.set(n === node.bytes.length && position === 0 ? node.bytes : node.bytes.subarray(position, position + n))
    return n
  }

  write(handle: number, from: Uint8Array, position: number): number {
    const h = this.handles[handle]
    if (!h) return -Errno.BADF
    const node = h.node
    const start = position < 0 || (h.flags & OpenFlag.APPEND) !== 0 ? node.size : position
    const end = start + from.length
    if (end > node.bytes.length) this.grow(node, end)
    if (start > node.size) node.bytes.fill(0, node.size, start)
    node.bytes.set(from, start)
    if (end > node.size) node.size = end
    node.mtime = node.ctime = this.now()
    this.changes?.data(node, start, end)
    this.changes?.node(node)
    return from.length
  }

  private grow(node: Node, size: number): void {
    // The first write often is the whole file. Later ones double.
    const next = new Uint8Array(node.bytes.length === 0 ? size : Math.max(size, node.bytes.length * 2))
    next.set(node.bytes.subarray(0, node.size))
    node.bytes = next
  }

  size(handle: number): number {
    return this.handles[handle]?.node.size ?? -Errno.BADF
  }

  truncate(handle: number, size: number): number {
    const node = this.handles[handle]?.node
    if (!node) return -Errno.BADF
    this.resize(node, size)
    return 0
  }

  private resize(node: Node, size: number): void {
    if (size > node.bytes.length) this.grow(node, size)
    if (size > node.size) node.bytes.fill(0, node.size, size)
    if (size === 0) node.bytes = NO_BYTES
    node.size = size
    node.mtime = node.ctime = this.now()
    this.changes?.node(node)
  }

  stat(dir: number, path: string, follow: boolean, out: Stat): number {
    const node = this.find(dir, path, follow)
    if (!node) return this.failed
    return fill(node, out)
  }

  fstat(handle: number, out: Stat): number {
    const node = this.handles[handle]?.node
    return node ? fill(node, out) : -Errno.BADF
  }

  inoOf(handle: number): number {
    return this.handles[handle]?.node.ino ?? -Errno.BADF
  }

  readdir(handle: number, cookie: number, sink: DirSink): number {
    const node = this.handles[handle]?.node
    if (!node) return -Errno.BADF
    if (!node.entries) return -Errno.NOTDIR
    if (cookie < 1 && !sink(".", node.ino, FileType.DIR, 1)) return 0
    if (cookie < 2 && !sink("..", node.parent!.ino, FileType.DIR, 2)) return 0
    const order = node.order
    for (let i = firstAfter(order, cookie); i < order.length; i++) {
      const e = order[i]!
      if (e.live && !sink(e.name, e.node.ino, e.node.type, e.cookie)) return 0
    }
    return 0
  }

  mkdir(dir: number, path: string, mode: number): number {
    const parent = this.parentOf(dir, path)
    if (!parent) return this.failed
    if (parent.entries!.has(this.leaf) || this.leaf === "" || this.leaf === "." || this.leaf === "..") return -Errno.EXIST
    this.add(parent, this.leaf, FileType.DIR, mode & 0o1777)
    return 0
  }

  unlink(dir: number, path: string): number {
    const parent = this.parentOf(dir, path)
    if (!parent) return this.failed
    const entry = parent.entries!.get(this.leaf)
    if (!entry) return -Errno.NOENT
    if (entry.node.type === FileType.DIR) return -Errno.ISDIR
    this.remove(parent, this.leaf, entry.node)
    return 0
  }

  rmdir(dir: number, path: string): number {
    const parent = this.parentOf(dir, path)
    if (!parent) return this.failed
    const node = parent.entries!.get(this.leaf)?.node
    if (!node) return -Errno.NOENT
    if (!node.entries) return -Errno.NOTDIR
    if (node.entries.size > 0) return -Errno.NOTEMPTY
    this.remove(parent, this.leaf, node)
    return 0
  }

  private remove(parent: Node, name: string, node: Node): void {
    this.detach(parent, name)
    this.changes?.entry(parent, name, undefined)
    this.unlinked(parent, node)
  }

  private unlinked(parent: Node, node: Node): void {
    parent.mtime = parent.ctime = node.ctime = this.now()
    if (node.type === FileType.DIR) {
      node.nlink = 0
      parent.nlink--
    } else {
      node.nlink--
    }
    this.changes?.node(node)
    this.dropIfUnused(node)
  }

  rename(fromDir: number, from: string, toDir: number, to: string): number {
    const source = this.parentOf(fromDir, from)
    if (!source) return this.failed
    const fromName = this.leaf
    // In Linux's order: both directories, and only then the names.
    const target = this.parentOf(toDir, to)
    if (!target) return this.failed
    const toName = this.leaf
    const node = source.entries!.get(fromName)?.node
    if (!node) return -Errno.NOENT
    for (let up: Node = target; node.entries; up = up.parent!) {
      if (up === node) return -Errno.INVAL
      if (up === up.parent) break
    }
    const old = target.entries!.get(toName)?.node
    if (old === node) return 0
    if (old?.entries && !node.entries) return -Errno.ISDIR
    if (old && !old.entries && node.entries) return -Errno.NOTDIR
    if (old?.entries && old.entries.size > 0) return -Errno.NOTEMPTY
    this.detach(source, fromName)
    if (old) this.detach(target, toName)
    this.attach(target, toName, node)
    if (node.entries) {
      source.nlink--
      target.nlink++
    }
    source.mtime = source.ctime = target.mtime = target.ctime = node.ctime = this.now()
    this.changes?.entry(source, fromName, undefined)
    this.changes?.entry(target, toName, node)
    if (old) this.unlinked(target, old)
    return 0
  }

  link(fromDir: number, from: string, toDir: number, to: string): number {
    const node = this.find(fromDir, from, false)
    if (!node) return this.failed
    const parent = this.parentOf(toDir, to)
    if (!parent) return this.failed
    if (parent.entries!.has(this.leaf)) return -Errno.EXIST
    if (node.entries) return -Errno.PERM
    this.attach(parent, this.leaf, node)
    node.nlink++
    node.ctime = parent.mtime = parent.ctime = this.now()
    this.changes?.node(node)
    this.changes?.entry(parent, this.leaf, node)
    return 0
  }

  symlink(target: string, dir: number, path: string): number {
    const parent = this.parentOf(dir, path)
    if (!parent) return this.failed
    if (parent.entries!.has(this.leaf)) return -Errno.EXIST
    const node = this.create(FileType.LINK, 0o777)
    node.target = target
    node.size = target.length
    this.attach(parent, this.leaf, node)
    parent.mtime = parent.ctime = node.ctime
    this.changes?.node(node)
    this.changes?.entry(parent, this.leaf, node)
    return 0
  }

  readlink(dir: number, path: string): string | number {
    const node = this.find(dir, path, false)
    if (!node) return this.failed
    return node.type === FileType.LINK ? node.target : -Errno.INVAL
  }

  utimes(handle: number, atime: bigint | undefined, mtime: bigint | undefined): number {
    const node = this.handles[handle]?.node
    if (!node) return -Errno.BADF
    const now = this.now()
    const msOf = (ns: bigint): number => (ns === TIME_NOW ? now : Number(ns) / 1e6)
    if (atime !== undefined) node.atime = msOf(atime)
    if (mtime !== undefined) node.mtime = msOf(mtime)
    node.ctime = now
    this.changes?.node(node)
    return 0
  }

  chmod(dir: number, path: string, mode: number): number {
    const node = this.find(dir, path, true)
    if (!node) return this.failed
    node.mode = mode
    node.ctime = this.now()
    this.changes?.node(node)
    return 0
  }

  flock(handle: number, kind: number): number {
    const h = this.handles[handle]
    if (!h) return -Errno.BADF
    const node = h.node
    const shared = node.lockShared - (h.lock === LockKind.SHARED ? 1 : 0)
    const taken = h.lock !== LockKind.EXCLUSIVE && node.lockHolder !== 0
    if (kind === LockKind.SHARED && taken) return -Errno.AGAIN
    if (kind === LockKind.EXCLUSIVE && (taken || shared > 0)) return -Errno.AGAIN
    node.lockShared = shared + (kind === LockKind.SHARED ? 1 : 0)
    node.lockHolder = kind === LockKind.EXCLUSIVE ? handle + 1 : h.lock === LockKind.EXCLUSIVE ? 0 : node.lockHolder
    h.lock = kind === LockKind.UNLOCK ? 0 : kind
    return 0
  }

  sync(): number {
    return this.onSync()
  }

  private fail(errno: number): undefined {
    this.failed = -errno
    return undefined
  }

  private find(dir: number, path: string, follow: boolean): Node | undefined {
    return this.walk(dir, path, path.length, follow, 0)
  }

  /** Walk to the directory that holds the last component, and leave that component in `leaf`. */
  private parentOf(dir: number, path: string): Node | undefined {
    let end = path.length
    while (end > 1 && path.charCodeAt(end - 1) === 47) end--
    const slash = path.lastIndexOf("/", end - 1)
    this.leaf = path.slice(slash + 1, end)
    const parent = slash < 0 ? this.start(dir, path) : this.walk(dir, path, slash + 1, true, 0)
    if (!parent) return undefined
    return parent.entries ? parent : this.fail(Errno.NOTDIR)
  }

  private start(dir: number, path: string): Node | undefined {
    if (path.length === 0) return this.fail(Errno.NOENT)
    return (path.charCodeAt(0) === 47 ? this.root : this.nodes.get(dir)) ?? this.fail(Errno.NOENT)
  }

  private links = 0
  private walk(dir: number, path: string, end: number, follow: boolean, depth: number): Node | undefined {
    if (depth === 0) this.links = 0
    let node = this.start(dir, path)
    let at = 0
    while (node && at < end) {
      if (path.charCodeAt(at) === 47) {
        at++
        if (at === end && !node.entries) return this.fail(Errno.NOTDIR)
        continue
      }
      let slash = path.indexOf("/", at)
      if (slash < 0 || slash > end) slash = end
      node = this.step(node, path.slice(at, slash), follow || slash < end, depth)
      at = slash
    }
    return node
  }

  private step(from: Node, name: string, follow: boolean, depth: number): Node | undefined {
    if (!from.entries) return this.fail(Errno.NOTDIR)
    if (name === ".") return from
    if (name === "..") return from.parent
    const node = from.entries.get(name)?.node
    if (!node) return this.fail(Errno.NOENT)
    if (node.type !== FileType.LINK || !follow) return node
    // All links on the way count, not only nested ones: links that name each other branch without end.
    if (++this.links > LOOP_MAX) return this.fail(Errno.LOOP)
    return this.walk(from.ino, node.target, node.target.length, true, depth + 1)
  }
}

function fill(node: Node, out: Stat): number {
  out.ino = out.row = node.ino
  out.type = node.type
  out.mode = node.mode
  out.uid = node.uid
  out.gid = node.gid
  out.nlink = node.nlink
  out.size = node.size
  putNs(out.times, Time.ACCESSED, nsOf(node.atime))
  putNs(out.times, Time.MODIFIED, nsOf(node.mtime))
  putNs(out.times, Time.CHANGED, nsOf(node.ctime))
  return 0
}

/** Index of the first entry whose cookie is above `cookie`. Cookies only grow along `order`. */
function firstAfter(order: readonly Entry[], cookie: number): number {
  let low = 0
  let high = order.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (order[mid]!.cookie <= cookie) low = mid + 1
    else high = mid
  }
  return low
}
