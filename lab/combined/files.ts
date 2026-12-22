/**
 * What the joined kernel needs from the file store beyond its interface: positions that processes share,
 * devices, directories to work in, and waits that stop one program instead of a whole Worker.
 */
import { BLOCK } from "../abi/calls.ts"
import { Errno, FileType, newStat, OpenFlag, ROOT_INO, SOURCE_WORDS, type Stat } from "../files/src/store.ts"
import { DentryField as D, HandleField as H, Head, InodeField as I, type Layout, LOAD_NAMES, LoadField, LoadState, PAGE } from "../files/src/shared/layout.ts"
import { SharedStore, SIZE_MOST, stepPages } from "../files/src/shared/shared-store.ts"
import { Condemned, type Handles } from "./kernel/kernel.ts"
import { MAX_FILES, MAX_PROCS } from "./kernel/layout.ts"
import type { SystemImage } from "./system-image.ts"

/** Write at the handle's position, and move it. */
const AT_POSITION = -2
/** Load requests of processes follow those of Workers. */
const FIRST_PROCESS_LOAD = 128
/** One write asks the disk for room this often. */
const ROOM_TRIES = 6
/** One read shows one state of the file. With more than this, its pages might not fit in the cache together. */
const LONGEST_READ = 1 << 20

/** Members of the store that are private to it. The joined kernel works below its interface in these places. */
interface Inside {
  cold: number
  begin(): void
  enter(): void
  end(): number
  abort(errno: number): number
  repair(): number
  finish(): void
  finishDying(): void
  endAndFree(): number
  tellIfChanged(): void
  opened(dir: number, path: string, flags: number, mode: number): number
  newHandle(ino: number, flags: number, owner: number): number
  releaseHandle(handle: number): void
  set(address: number, value: number): void
  setFloat(address: number, value: number): void
  inode(ino: number): number
  handleInode(handle: number): number
  openInode(record: number): void
  dirtyInode(ino: number): void
  takeTime(): void
  touch(ino: number): void
  parentOf(dir: number, path: string): number
  pack(path: string, from: number, to: number): void
  find(parent: number): number
  add(parent: number, type: number, mode: number): number
  leafFrom: number
  leafTo: number
  clearPastEnd(ino: number, size: number, until: number): number
  isDiskFull(): boolean
  plan(pages: number): void
  copyIn(ino: number, from: Uint8Array, start: number, size: number): number
  copyOut(ino: number, into: Uint8Array, position: number): number
  freeReplaced(): void
  lacks(result: number): boolean
  withRoom(ino: number, change: () => number): number
  fetch(ino: number, count: number): number
  consistent(sequence: number, attempt: () => number): number
  readSource(ino: number, into: Int32Array): void
  readonly f: Float64Array
}

/** In place of a program of the system image: this page does not know contents with that hash. */
export const NO_PROGRAM = -1

/** The owner of a handle is a row plus one. Those that a Worker has for itself name rows that do not exist. */
const rowless = (worker: number): number => MAX_FILES + worker

/** The rows of a file that is being opened. Both run inside the change. */
export interface Opening {
  /** 0 when there is room in the kernel's tables, or -errno. */
  room(): number
  /** The row that `room` found. */
  readonly row: number
  /** Fill them. What it returns is the result, and below zero undoes everything. */
  attach(ino: number, handle: number): number
}

export class Files extends SharedStore implements Handles {
  /** The process whose call may wait for the disk. Without one, the whole Worker waits. */
  waiter = -1
  /** Notes that this process waits for the disk Worker. */
  onWait: (slot: number) => void = () => {}
  private readonly inside: Inside

  constructor(memory: SharedArrayBuffer, at: Layout, lockAs: number) {
    super(memory, at, rowless(lockAs - 1) + 1, lockAs)
    this.inside = this as unknown as Inside
    this.loader = {
      load: (ino, first, count) => this.askPages(ino, first, count),
      names: (directory) => this.askPages(directory, LOAD_NAMES, 0),
    }
    this.onSync = () => this.askRoom()
    // The store would put a Worker that is being stopped to sleep, where Chromium needs two seconds to end it.
    this.lock.onRetired = () => {
      throw new Condemned("this Worker was told to stop")
    }
  }

  /** For whom the next path is looked up. */
  actFor(uid: number, gid: number): void {
    this.uid = uid
    this.gid = gid
  }
  private actForSystem(): void {
    this.actFor(0, 0)
  }

  // ---- Waiting for the disk ----

  private askPages(ino: number, first: number, count: number): number {
    const { w, waiter } = this
    if (this.isLost) return -Errno.IO
    const at = Head.LOADS + (waiter < 0 ? this.lock.owner : FIRST_PROCESS_LOAD + waiter) * LoadField.WORDS
    const state = at + LoadField.STATE
    if (Atomics.load(w, state) === LoadState.ASKED) {
      if (waiter >= 0) return this.answered(at)
      this.awaitAnswer(state)
    }
    if (Atomics.load(w, state) === LoadState.DONE && waiter >= 0) {
      Atomics.store(w, state, LoadState.NONE)
      // A process that is gone may have left the answer to a question of its own.
      const ours = w[at + LoadField.INODE] === ino && w[at + LoadField.FIRST] === first
      if (ours && w[at + LoadField.ERRNO] !== 0) return w[at + LoadField.ERRNO]!
    }
    w[at + LoadField.INODE] = ino
    w[at + LoadField.FIRST] = first
    w[at + LoadField.COUNT] = count
    Atomics.store(w, state, LoadState.ASKED)
    // Either `loseDisk` sees the question, or this sees that nobody will answer it.
    if (this.isLost) return -Errno.IO
    this.wakeDisk()
    if (waiter >= 0) return this.answered(at)
    this.awaitAnswer(state)
    return w[at + LoadField.ERRNO]!
  }
  /** The page's own thread may not sleep. */
  private awaitAnswer(state: number): void {
    const { w, lock } = this
    while (Atomics.load(w, state) === LoadState.ASKED) if (lock.mayPark) Atomics.wait(w, state, LoadState.ASKED)
  }
  /** `BLOCK` while the disk Worker has not answered the process that waits. */
  private answered(at: number): number {
    const { w } = this
    this.onWait(this.waiter)
    // It may have answered before it could see who waits, and then it wakes nobody.
    if (Atomics.load(w, at + LoadField.STATE) === LoadState.ASKED) return BLOCK
    Atomics.store(w, at + LoadField.STATE, LoadState.NONE)
    return w[at + LoadField.ERRNO]!
  }
  private wakeDisk(): void {
    Atomics.add(this.w, Head.DISK_WAKE, 1)
    Atomics.notify(this.w, Head.DISK_WAKE)
  }
  private readonly roomTries = new Uint8Array(MAX_PROCS)
  /** Changes that wait for the disk hold all pages. After a commit there is room again, or a reason why not. */
  private askRoom(): number {
    const { waiter } = this
    if (!this.isDurable) return -Errno.NOSPC
    if (waiter < 0) return this.waitSync(this.askSync())
    if (++this.roomTries[waiter]! > ROOM_TRIES) return this.settledRoom(-Errno.NOSPC)
    const ticket = this.askSync()
    this.onWait(waiter)
    return this.reached(ticket) ? this.syncResult() : BLOCK
  }
  /** Another process has this slot now. */
  greet(slot: number): void {
    this.roomTries[slot] = 0
  }
  /** The write that asked for room is over. */
  private settledRoom(result: number): number {
    if (this.waiter >= 0 && result !== BLOCK) this.roomTries[this.waiter] = 0
    return result
  }
  /** The disk Worker is gone, so nothing can be saved any more. */
  get isLost(): boolean {
    return Atomics.load(this.w, Head.DISK_GONE) !== 0
  }
  get isDurable(): boolean {
    return this.w[Head.DURABLE] === 1
  }
  /** `BLOCK` until the disk has everything that `ticket` stands for. */
  synced(ticket: number, slot: number): number {
    if (this.reached(ticket)) return this.syncResult()
    this.onWait(slot)
    return this.reached(ticket) ? this.syncResult() : BLOCK
  }
  private reached(ticket: number): boolean {
    return this.isLost || Atomics.load(this.w, Head.SYNC_DONE) - ticket >= 0
  }
  private syncResult(): number {
    return this.isLost ? -Errno.IO : 0 - Atomics.load(this.w, Head.SYNC_ERRNO)
  }

  // ---- Handles ----

  /** Open a path for a process. Its row in the kernel's tables comes to be in the same change as the handle. */
  openFor(dir: number, path: string, flags: number, mode: number, rows: Opening): number {
    const once = (): number => this.openOnce(dir, path, flags, mode, rows)
    const result = once()
    return this.inside.lacks(result) ? this.inside.withRoom(0, once) : result
  }
  private openOnce(dir: number, path: string, flags: number, mode: number, rows: Opening): number {
    const { inside, w } = this
    inside.begin()
    // First what does not depend on the path: a full table must not leave a new file behind.
    const room = rows.room()
    if (room < 0) return inside.abort(room)
    if (w[Head.HANDLE_FREE] === 0 && w[Head.HANDLE_HIGH] === this.at.handles) return inside.abort(-Errno.NFILE)
    const ino = inside.opened(dir, path, flags, mode)
    if (ino < 0) return inside.abort(ino)
    const result = rows.attach(ino, inside.newHandle(ino, flags, rows.row + 1))
    // Working somewhere else may have closed the directory before.
    this.isReleasing = false
    if (result < 0) return inside.abort(result)
    inside.endAndFree()
    return result
  }

  // Inside changes of the kernel, see `Handles`.
  private isReleasing = false
  release(handle: number): void {
    this.isReleasing = true
    this.inside.releaseHandle(handle)
  }
  settle(): void {
    if (!this.isReleasing) return
    this.isReleasing = false
    this.inside.finish()
    this.inside.finishDying()
    this.inside.tellIfChanged()
  }
  /** What the holder of the lock left half done is undone or finished, and a file that was being freed is freed. */
  mend(): number {
    this.isReleasing = false
    const undone = this.inside.repair()
    this.inside.tellIfChanged()
    return undone
  }
  /** Handles without a row that this Worker had, as for a script that it was about to start. */
  orphansOf(worker: number): number[] {
    return this.handles().flatMap(({ handle, row }) => (row === rowless(worker) ? [handle] : []))
  }
  private get f64(): Float64Array {
    return this.inside.f
  }
  private positionAt(handle: number): number {
    return (this.at.handle + handle * H.WORDS + H.POSITION) >> 1
  }
  position(handle: number): number {
    return this.f64[this.positionAt(handle)]!
  }
  setPosition(handle: number, to: number): void {
    this.f64[this.positionAt(handle)] = to
  }
  /** `O_APPEND` can be switched on and off. */
  setAppend(handle: number, on: boolean): void {
    const at = this.at.handle + handle * H.WORDS + H.FLAGS
    if (on) Atomics.or(this.w, at, OpenFlag.APPEND)
    else Atomics.and(this.w, at, ~OpenFlag.APPEND)
  }

  /** Read at the position and move it. `shared`: another process may do so at the same time. */
  readNext(handle: number, into: Uint8Array, shared: boolean): number {
    const target = into.length > LONGEST_READ ? into.subarray(0, LONGEST_READ) : into
    if (shared) return this.readShared(handle, target)
    const at = this.positionAt(handle)
    const from = this.f64[at]!
    const n = this.read(handle, target, from)
    if (n > 0) this.f64[at] = from + n
    return n
  }
  private readShared(handle: number, into: Uint8Array): number {
    const { inside } = this
    const ino = inside.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    const at = this.positionAt(handle)
    for (;;) {
      inside.enter()
      const from = this.f64[at]!
      const n = inside.copyOut(ino, into, from)
      const { cold } = inside
      if (cold < 0) this.f64[at] = from + n
      this.lock.drop()
      if (cold < 0) return n
      const errno = inside.fetch(ino, Math.ceil((from + into.length) / PAGE) - cold)
      if (errno < 0) return errno
    }
  }

  /** Write at the position, or at the end with `O_APPEND`, and move the position in the same change. */
  writeNext(handle: number, from: Uint8Array): number {
    const most = stepPages(this.at) * PAGE
    const part = from.length > most ? from.subarray(0, most) : from
    return this.settledRoom(this.inside.withRoom(this.inside.handleInode(handle), () => this.writeOne(handle, part, AT_POSITION)))
  }
  /** The store's `writeStep`, with a position that is read and moved under the lock. */
  private writeOne(handle: number, from: Uint8Array, position: number): number {
    const { inside } = this
    const ino = inside.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (from.length === 0) return 0
    inside.begin()
    if (inside.isDiskFull()) return inside.abort(-Errno.NOSPC)
    inside.plan(Math.ceil(from.length / PAGE))
    const r = inside.inode(ino)
    const h = this.at.handle + handle * H.WORDS
    const size = inside.f[(r + I.SIZE) >> 1]!
    const place = position === AT_POSITION ? inside.f[(h + H.POSITION) >> 1]! : position
    const start = (this.w[h + H.FLAGS]! & OpenFlag.APPEND) !== 0 ? size : place
    if (start >= SIZE_MOST) return inside.abort(-Errno.FBIG)
    const taken = start + from.length > SIZE_MOST ? from.subarray(0, SIZE_MOST - start) : from
    inside.openInode(r)
    const errno = (start > size ? inside.clearPastEnd(ino, size, start) : 0) || inside.copyIn(ino, taken, start, size)
    if (errno !== 0) return inside.abort(errno)
    inside.freeReplaced()
    if (start + taken.length > size) inside.setFloat(r + I.SIZE, start + taken.length)
    if (position === AT_POSITION) inside.setFloat(h + H.POSITION, start + taken.length)
    inside.takeTime()
    inside.touch(ino)
    inside.end()
    return taken.length
  }

  // ---- Names and nodes ----

  /** The number of a device. */
  private setAux(ino: number, aux: number): void {
    const { inside } = this
    inside.begin()
    const r = inside.inode(ino)
    inside.openInode(r)
    inside.set(r + I.AUX, aux)
    inside.dirtyInode(ino)
    inside.end()
  }
  /** The programs of this page. */
  image: Pick<SystemImage, "find"> | undefined
  private readonly source = new Int32Array(SOURCE_WORDS)
  /** Inside a change. Of a device its number, of a file as `programIn`. */
  auxOf(ino: number): number {
    const r = this.inside.inode(ino)
    const aux = this.w[r + I.AUX]!
    if (aux === 0 || this.typeOf(ino) !== FileType.FILE) return aux
    this.inside.readSource(ino, this.source)
    return this.programWith(this.source, this.inside.f[(r + I.SIZE) >> 1]!)
  }
  /** Which program of the system image a file is, plus one. 0 when it has its own contents, `NO_PROGRAM` when this page does not know them. */
  programIn({ type, aux, source, size }: Stat): number {
    return type === FileType.FILE && aux !== 0 ? this.programWith(source, size) : 0
  }
  private programWith(source: Int32Array, size: number): number {
    const index = this.image?.find(source, size) ?? -1
    return index < 0 ? NO_PROGRAM : index + 1
  }
  typeOf(ino: number): number {
    return this.w[this.inside.inode(ino) + I.MODE]! >>> 16
  }
  device(path: string, rdev: number): void {
    this.actForSystem()
    const out = newStat()
    if (this.stat(ROOT_INO, path, false, out) === 0) return
    const { inside } = this
    inside.begin()
    const parent = inside.parentOf(ROOT_INO, path)
    if (parent < 0) return void inside.abort(parent)
    inside.pack(path, inside.leafFrom, inside.leafTo)
    const ino = inside.add(parent, FileType.CHAR, 0o666)
    if (ino < 0) throw new Error(`${path}: ${inside.abort(ino)}`)
    inside.end()
    this.setAux(ino, rdev)
  }
  /** A file whose bytes are not in the store, only what they are, their size and its mode. */
  imageFile(path: string, source: Int32Array, size: number): void {
    this.actForSystem()
    this.unlink(ROOT_INO, path)
    const handle = this.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o755)
    if (handle < 0) throw new Error(`${path}: ${handle}`)
    const errno = this.setSource(handle, source, size)
    this.close(handle)
    if (errno < 0) throw new Error(`${path}: ${errno}`)
  }
  /** Somebody opened an image file for writing: it gets bytes of its own. */
  materialize(handle: number, bytes: () => Uint8Array): number {
    const errno = this.size(handle) > 0 ? this.writeAll(handle, bytes()) : 0
    return errno < 0 ? errno : this.setSource(handle, undefined, this.size(handle))
  }
  makeDirs(path: string): void {
    this.actForSystem()
    for (let end = path.indexOf("/", 1); end >= 0; end = path.indexOf("/", end + 1)) this.mkdir(ROOT_INO, path.slice(0, end), 0o755)
    this.mkdir(ROOT_INO, path, 0o755)
  }
  /** Create or replace a whole file. */
  put(path: string, bytes: Uint8Array, mode = 0o644): void {
    this.makeDirs(path.slice(0, path.lastIndexOf("/")) || "/")
    const handle = this.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.TRUNC, mode)
    if (handle < 0) throw new Error(`${path}: ${handle}`)
    const errno = this.writeAll(handle, bytes)
    this.close(handle)
    if (errno < 0) throw new Error(`${path}: ${errno}`)
  }
  /** 0, or why not everything could be written. */
  private writeAll(handle: number, bytes: Uint8Array): number {
    for (let at = 0; at < bytes.length; ) {
      const n = this.write(handle, bytes.subarray(at), at)
      if (n < 0) return n
      at += n
    }
    return 0
  }

  /** The absolute name of a directory. */
  pathOf(ino: number): string | number {
    let path = ""
    const result = this.inside.consistent(Head.NAMES, () => {
      path = ""
      for (let at = ino; at !== ROOT_INO; ) {
        const parent = this.w[this.inside.inode(at) + I.PARENT]!
        const d = this.entryOf(parent, at)
        if (d === 0) return -Errno.NOENT
        path = `/${this.nameOf(d)}${path}`
        at = parent
      }
      return 0
    })
    return result < 0 ? result : path || "/"
  }
  private entryOf(parent: number, child: number): number {
    const { w, at } = this
    let steps = 0
    for (let d = w[this.inside.inode(parent) + I.FIRST]!; d > 0 && steps < at.dentries; steps++) {
      if (w[at.dentry + d * D.WORDS + D.CHILD] === child) return d
      d = w[at.dentry + d * D.WORDS + D.NEXT]!
    }
    return 0
  }

  /** Open handles, for the checks. */
  handles(): { handle: number; row: number; ino: number }[] {
    const { w, at } = this
    const open: { handle: number; row: number; ino: number }[] = []
    for (let handle = 1; handle < w[Head.HANDLE_HIGH]!; handle++) {
      const h = at.handle + handle * H.WORDS
      if (w[h + H.INODE] !== 0) open.push({ handle, row: w[h + H.OWNER]! - 1, ino: w[h + H.INODE]! })
    }
    return open
  }
}
