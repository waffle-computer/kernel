/**
 * What the joined kernel needs from the file store beyond its interface: positions that processes share,
 * devices, directories to work in, and waits that stop one program instead of a whole Worker.
 */
import { BLOCK } from "../abi/calls.ts"
import { Whence } from "../abi/wire.ts"
import { Errno, FileType, newStat, OpenFlag, ROOT_INO, type Stat } from "../files/src/store.ts"
import { Change } from "../files/src/shared/witness.ts"
import { DentryField as D, HandleField as H, Head, InodeField as I, type Layout, LOAD_NAMES, LoadField, LoadState, PAGE } from "../files/src/shared/layout.ts"
import { cutToFit, MORE, SharedStore, SIZE_MOST, stepPages } from "../files/src/shared/shared-store.ts"
import { sleep } from "../files/src/shared/sleep.ts"
import { Condemned, type Handles } from "./kernel/kernel.ts"
import { MAX_FILES, MAX_PROCS, USER } from "./kernel/layout.ts"

/** Write at the handle's position, and move it. */
const AT_POSITION = -2
/** Load requests of processes follow those of Workers. */
const FIRST_PROCESS_LOAD = 128
/** One write asks the disk for room this often. */
const ROOM_TRIES = 6
/** So often a read that waits for the disk is made again for all of its bytes. */
const READ_TRIES = 32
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
  pauseStep(): number
  reapStep(): void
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
  leafIsDots(path: string): boolean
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
  readonly f: Float64Array
}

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

  private readonly found = newStat()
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
      if (waiter < 0) this.awaitAnswer(state)
      else if (this.isAsked(state)) return BLOCK
    }
    if (Atomics.load(w, state) === LoadState.DONE && waiter >= 0) {
      Atomics.store(w, state, LoadState.NONE)
      // A process that is gone, or a call that was cut short, may have left the answer to a question of its own.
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
    if (waiter < 0) this.awaitAnswer(state)
    else if (this.isAsked(state)) return BLOCK
    else Atomics.store(w, state, LoadState.NONE)
    return w[at + LoadField.ERRNO]!
  }
  /** The page's own thread may not sleep. */
  private awaitAnswer(state: number): void {
    const { w, lock } = this
    while (Atomics.load(w, state) === LoadState.ASKED) if (lock.mayPark) sleep(w, state, LoadState.ASKED)
  }
  /** Notes who waits, and says whether the disk Worker has not answered yet. It may have before it could see who waits, and then it wakes nobody. */
  private isAsked(state: number): boolean {
    this.onWait(this.waiter)
    return Atomics.load(this.w, state) === LoadState.ASKED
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
  /** What a call of this process has asked for is over, or another process has the slot. */
  callOver(slot: number): void {
    this.roomTries[slot] = this.readTries[slot] = 0
  }
  private readonly readTries = new Uint8Array(MAX_PROCS)
  /** Programs seldom expect fewer bytes of a file than there are. So a read waits for all, unless they push each other out of memory. */
  protected override cutShort(done: number, errno: number): number {
    if (errno === BLOCK && ++this.readTries[this.waiter]! < READ_TRIES) return BLOCK
    return done > 0 ? done : errno
  }
  /** The read that asked for pages is over. */
  private settledRead(result: number): number {
    if (this.waiter >= 0 && result !== BLOCK) this.readTries[this.waiter] = 0
    return result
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
    if (ino === MORE) return inside.pauseStep()
    if (ino < 0) return inside.abort(ino)
    const handle = inside.newHandle(ino, flags, rows.row + 1)
    const result = rows.attach(ino, handle)
    // Working somewhere else may have closed the directory before.
    this.isReleasing = false
    if (result < 0) return inside.abort(result)
    this.tellOpened(handle, dir, path)
    inside.end()
    return result
  }

  // Inside changes of the kernel, see `Handles`.
  private isReleasing = false
  release(handle: number): void {
    this.isReleasing = true
    this.inside.releaseHandle(handle)
  }
  inodeOf(handle: number): number {
    return this.inside.handleInode(handle)
  }
  settle(): void {
    if (!this.isReleasing) return
    this.isReleasing = false
    this.inside.finish()
    if (this.mayReap) this.inside.reapStep()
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
  /** Moves the position, and answers where it is now. `shared` as in `readNext`. */
  seek(handle: number, offset: number, whence: number, shared: boolean): number {
    if (whence < Whence.SET || whence > Whence.END) return -Errno.INVAL
    if (offset === 0 && whence === Whence.CUR) return this.position(handle)
    if (shared) this.inside.enter()
    const to = this.seekBase(handle, whence) + offset
    const isPlace = to >= 0 && to <= SIZE_MOST
    if (isPlace) this.f64[this.positionAt(handle)] = to
    if (shared) this.lock.drop()
    return isPlace ? to : -Errno.INVAL
  }
  seekBase(handle: number, whence: number): number {
    if (whence === Whence.SET) return 0
    return whence === Whence.CUR ? this.position(handle) : this.size(handle)
  }
  /** For a file whose `size` bytes are elsewhere: from where to read up to `most` of them. It moves the position. */
  advance(handle: number, size: number, most: number, shared: boolean): number {
    if (shared) this.inside.enter()
    const at = this.positionAt(handle)
    const from = this.f64[at]!
    const n = Math.min(size - from, most)
    if (n > 0) this.f64[at] = from + n
    if (shared) this.lock.drop()
    return from
  }
  /** `O_APPEND` can be switched on and off. */
  setAppend(handle: number, on: boolean): void {
    const at = this.at.handle + handle * H.WORDS + H.FLAGS
    if (on) Atomics.or(this.w, at, OpenFlag.APPEND)
    else Atomics.and(this.w, at, ~OpenFlag.APPEND)
  }

  /**
   * Read at the position and move it. `shared`: another process or thread may do so at the same time. A position that others move
   * under the lock is moved under the lock by everybody, or a seek could be lost.
   */
  readNext(handle: number, into: Uint8Array, shared: boolean): number {
    const target = into.length > LONGEST_READ ? into.subarray(0, LONGEST_READ) : into
    if (shared) return this.readShared(handle, target)
    const at = this.positionAt(handle)
    const from = this.f64[at]!
    const n = this.settledRead(this.read(handle, target, from))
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
      if (cold < 0) {
        if (this.hears(Change.READ) && n > 0) this.tellRead(handle, ino)
        return this.stepAsideAfter(n)
      }
      const errno = inside.fetch(ino, Math.ceil((from + into.length) / PAGE) - cold)
      if (errno < 0) return errno
    }
  }

  /** Read at `from` and leave the position alone. */
  readAt(handle: number, into: Uint8Array, from: number): number {
    return this.settledRead(this.read(handle, into.length > LONGEST_READ ? into.subarray(0, LONGEST_READ) : into, from))
  }

  /** Write at the position, or at the end with `O_APPEND`, and move the position in the same change. With `to` it stays, and the bytes go there. */
  writeNext(handle: number, from: Uint8Array, to = AT_POSITION): number {
    const most = stepPages(this.at) * PAGE
    const part = from.length > most ? from.subarray(0, most) : from
    return this.settledRoom(this.writeWithRoom(handle, () => this.writeOne(handle, part, to)))
  }
  /** The store's `writeStep`, with a position that is read and moved under the lock. */
  private writeOne(handle: number, all: Uint8Array, position: number): number {
    const { inside } = this
    const ino = inside.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (all.length === 0) return 0
    inside.begin()
    if (inside.isDiskFull()) return inside.abort(-Errno.NOSPC)
    inside.plan(Math.ceil(all.length / PAGE))
    const r = inside.inode(ino)
    const h = this.at.handle + handle * H.WORDS
    const size = inside.f[(r + I.SIZE) >> 1]!
    const place = position === AT_POSITION ? inside.f[(h + H.POSITION) >> 1]! : position
    const start = (this.w[h + H.FLAGS]! & OpenFlag.APPEND) !== 0 ? size : place
    const from = cutToFit(all, start)
    if (from.length === 0) return inside.abort(-Errno.FBIG)
    inside.openInode(r)
    const errno = (start > size ? inside.clearPastEnd(ino, size, start) : 0) || inside.copyIn(ino, from, start, size)
    if (errno !== 0) return inside.abort(errno)
    inside.freeReplaced()
    if (start + from.length > size) inside.setFloat(r + I.SIZE, start + from.length)
    if (position === AT_POSITION) inside.setFloat(h + H.POSITION, start + from.length)
    inside.takeTime()
    inside.touch(ino)
    this.tellOpen(Change.WRITTEN, ino, handle)
    inside.end()
    return from.length
  }

  // ---- Names and nodes ----

  /** A device number, or a program of the system image plus one. */
  private setAux(ino: number, aux: number): void {
    const { inside } = this
    inside.begin()
    const r = inside.inode(ino)
    inside.openInode(r)
    inside.set(r + I.AUX, aux)
    inside.dirtyInode(ino)
    inside.end()
  }
  /** Not for a directory. */
  auxOf(ino: number): number {
    return this.w[this.inside.inode(ino) + I.AUX]!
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
  /** A change of other tables that looks up a path. It is made again when names of the way had to come from the disk. */
  withNames(change: () => number): number {
    return this.inside.withRoom(0, change)
  }
  /** Whether such a change found that names have to come first. */
  wantsNames(result: number): boolean {
    return this.inside.lacks(result)
  }
  /** A file that names a row of the kernel's tables, such as a socket. `attach` runs in the same change and answers the row, or what went wrong. */
  node(dir: number, path: string, type: number, mode: number, attach: (ino: number) => number): number {
    const { inside } = this
    return inside.withRoom(0, () => {
      inside.begin()
      const parent = inside.parentOf(dir, path)
      if (parent < 0) return inside.abort(parent)
      if (inside.leafIsDots(path)) return inside.abort(-Errno.EXIST)
      inside.pack(path, inside.leafFrom, inside.leafTo)
      if (inside.find(parent) !== 0) return inside.abort(-Errno.EXIST)
      // A slash at the end asks for a directory.
      if (inside.leafTo < path.length) return inside.abort(-Errno.NOENT)
      const ino = inside.add(parent, type, mode)
      const row = ino < 0 ? ino : attach(ino)
      if (row < 0) return inside.abort(row)
      inside.set(inside.inode(ino) + I.AUX, row)
      return inside.end()
    })
  }
  /** A file whose bytes are program `image` of the system image. Only its size and mode are in the store. */
  imageFile(path: string, image: number, size: number): void {
    this.actForSystem()
    this.unlink(ROOT_INO, path)
    const handle = this.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE, 0o755)
    if (handle < 0) throw new Error(`${path}: ${handle}`)
    this.truncate(handle, size)
    this.setAux(this.inoOf(handle), image + 1)
    this.close(handle)
  }
  /** Somebody opened an image file for writing: it gets bytes of its own. */
  materialize(handle: number, bytes: Uint8Array): number {
    if (this.size(handle) > 0) {
      const errno = this.writeAll(handle, bytes)
      if (errno < 0) return errno
    }
    this.setAux(this.inoOf(handle), 0)
    return 0
  }
  /** A new directory belongs to the owner of the one that it is in, for whom the caller acts from then on. */
  makeDirs(path: string): void {
    this.actForSystem()
    for (let end = path.indexOf("/", 1); end >= 0; end = path.indexOf("/", end + 1)) this.makeDir(path.slice(0, end))
    this.makeDir(path)
  }
  private makeDir(path: string): void {
    const { found } = this
    this.mkdir(ROOT_INO, path, 0o755)
    if (this.stat(ROOT_INO, path, true, found) === 0) this.actFor(found.uid, found.gid)
  }
  /** A directory in which programs can write. */
  giveDir(path: string): void {
    this.makeDirs(path)
    if (this.uid === USER) return
    this.actForSystem()
    this.chown(ROOT_INO, path, USER, USER)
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
