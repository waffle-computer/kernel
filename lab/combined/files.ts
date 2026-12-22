/**
 * What the joined kernel needs from the file store beyond its interface: positions that processes share,
 * devices, directories to work in, and waits that stop one program instead of a whole Worker.
 */
import { BLOCK } from "../abi/calls.ts"
import { Errno, FileType, newStat, OpenFlag, ROOT_INO, type Stat } from "../files/src/store.ts"
import { COMPUTED, DentryField as D, DentryFlag, HandleField as H, Head, InodeField as I, type Layout, LoadField, LoadState, ModeFlag, MountField, PAGE } from "../files/src/shared/layout.ts"
import { mountRow, volumesOf } from "../files/src/shared/mounts.ts"
import { cutToFit, SharedStore, stepPages, UNKNOWN } from "../files/src/shared/shared-store.ts"
import { OPEN_FILE } from "../late/open-file.ts"
import { FIRST_PROCESS_ROW, Questions } from "../late/questions.ts"
import { Condemned, type Handles } from "./kernel/kernel.ts"
import { MAX_FILES, MAX_PROCS } from "./kernel/layout.ts"

/** Write at the handle's position, and move it. */
const AT_POSITION = -2
/** One write asks the disk for room this often. */
const ROOM_TRIES = 6
/** One read shows one state of the file. With more than this, its pages might not fit in the cache together. */
const LONGEST_READ = 1 << 20

/** Members of the store that are private to it. The joined kernel works below its interface in these places. */
interface Inside {
  cold: number
  readonly nameHash: number
  readonly nameLength: number
  readonly nameBytes: Uint8Array
  begin(): void
  enter(): void
  end(): number
  abort(errno: number): number
  repair(): number
  finish(): void
  openNames(): void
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
  touch(ino: number, now: number): void
  parentOf(dir: number, path: string): number
  pack(path: string, from: number, to: number): void
  find(parent: number): number
  add(parent: number, type: number, mode: number): number
  leafFrom: number
  leafTo: number
  clearPastEnd(ino: number, size: number, until: number): number
  lacksRoom(ino: number): boolean
  plan(pages: number): void
  copyIn(ino: number, from: Uint8Array, start: number, size: number): number
  copyOut(ino: number, into: Uint8Array, position: number): number
  freeReplaced(): void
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
  /** What processes want from the page. */
  readonly questions: Questions
  private readonly inside: Inside

  constructor(memory: SharedArrayBuffer, at: Layout, lockAs: number) {
    super(memory, at, rowless(lockAs - 1) + 1, lockAs)
    this.inside = this as unknown as Inside
    this.questions = new Questions(this.w)
    this.loader = { load: (ino, first, count) => this.askPages(ino, first, count) }
    this.onSync = () => this.askRoom()
    // The store would put a Worker that is being stopped to sleep, where Chromium needs two seconds to end it.
    this.lock.onRetired = () => {
      throw new Condemned("this Worker was told to stop")
    }
  }

  /** The process that `/proc/self` stands for, or -1. */
  self = -1
  /** For whom the next path is looked up. */
  actFor(uid: number, gid: number, self = -1): void {
    this.uid = uid
    this.gid = gid
    this.self = self
  }
  private actForSystem(): void {
    this.actFor(0, 0)
  }

  // ---- Waiting for the disk ----

  private askPages(ino: number, first: number, count: number): number {
    const { w, waiter } = this
    if (this.isLost) return -Errno.IO
    const at = Head.LOADS + (waiter < 0 ? this.lock.owner : FIRST_PROCESS_ROW + waiter) * LoadField.WORDS
    const state = at + LoadField.STATE
    if (Atomics.load(w, state) === LoadState.ASKED) {
      if (waiter >= 0) return this.answered(at)
      while (Atomics.load(w, state) === LoadState.ASKED) Atomics.wait(w, state, LoadState.ASKED)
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
    while (Atomics.load(w, state) === LoadState.ASKED) Atomics.wait(w, state, LoadState.ASKED)
    return w[at + LoadField.ERRNO]!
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
    this.questions.withdraw(slot)
  }

  // ---- Waiting for the page ----

  /** The directory of the name that the last lookup did not know. */
  private unknownIn = 0
  /** The answer that the last lookup used up. */
  private usedAnswer = false
  /** The page may know more about the packed name, unless it has said already that there is no such name. */
  protected override unknown(parent: number): number {
    const { waiter } = this
    // The host itself never waits for the page.
    if (waiter < 0) return -Errno.NOENT
    this.unknownIn = parent
    const answer = this.questions.answerFor(waiter, parent, this.inside.nameHash)
    if (answer === 0) return UNKNOWN
    this.usedAnswer = true
    return answer
  }
  /** A call that sets `waiter` first is over, or it has to wait and answers `BLOCK`. */
  waited(result: number): number {
    const { waiter } = this
    if (waiter < 0) return result
    const answer = result === UNKNOWN ? this.askName(waiter) : result === OPEN_FILE ? -Errno.ACCES : result
    this.waiter = -1
    if (answer === BLOCK) return answer
    this.roomTries[waiter] = 0
    if (this.usedAnswer) this.questions.withdraw(waiter)
    this.usedAnswer = false
    return answer
  }
  private askName(slot: number): number {
    const { inside, unknownIn } = this
    const name = String.fromCharCode(...inside.nameBytes.subarray(0, inside.nameLength))
    return this.questions.ask(slot, unknownIn, unknownIn, inside.nameHash, name) || -Errno.NOENT
  }
  /** `BLOCK` until the page has brought the contents of a file whose `AUX` is `mark`, or why it could not. */
  askContents(slot: number, ino: number, mark: number): number {
    return this.questions.ask(slot, ino, mark) || -Errno.IO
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
    return result === -Errno.NOSPC && this.isDurable ? this.inside.withRoom(0, once) : result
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
  get f64(): Float64Array {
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
  private writeOne(handle: number, all: Uint8Array, position: number): number {
    const { inside } = this
    const ino = inside.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (all.length === 0) return 0
    inside.begin()
    if (inside.lacksRoom(ino)) return inside.abort(-Errno.NOSPC)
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
    inside.touch(ino, Date.now())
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
    return ino >= COMPUTED ? 0 : this.w[this.inside.inode(ino) + I.AUX]!
  }
  typeOf(ino: number): number {
    return ino >= COMPUTED ? this.computed!.typeOf(ino) : this.w[this.inside.inode(ino) + I.MODE]! >>> 16
  }
  device(path: string, rdev: number): void {
    this.actForSystem()
    const out = { ino: 0 } as Stat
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
  /** A file whose contents the page brings when they are first wanted. All else about it is right from the start. */
  pend(path: string, id: number, size: number, mode = 0o644): number {
    this.actForSystem()
    const { inside } = this
    inside.begin()
    const parent = inside.parentOf(ROOT_INO, path)
    if (parent < 0) return inside.abort(parent)
    inside.pack(path, inside.leafFrom, inside.leafTo)
    if (inside.find(parent) !== 0) return inside.abort(-Errno.EXIST)
    const ino = inside.add(parent, FileType.FILE, mode)
    if (ino < 0) return inside.abort(ino)
    const r = inside.inode(ino)
    inside.setFloat(r + I.SIZE, size)
    if (size > 0) inside.set(r + I.AUX, -id)
    return inside.end()
  }
  /** The contents of a pending file have come. Only the last step takes the mark away, so nobody sees a part of them. */
  fillPending(ino: number, mark: number, bytes: Uint8Array): number {
    const { inside } = this
    const step = stepPages(this.at) * PAGE
    for (let from = 0; ; from += step) {
      const isLast = from + step >= bytes.length
      const errno = inside.withRoom(ino, () => this.fillStep(ino, mark, bytes.subarray(from, from + step), from, isLast ? bytes.length : -1))
      if (errno !== 0 || isLast) return errno
    }
  }
  /** `total` is how many bytes there were when these are the last ones. */
  private fillStep(ino: number, mark: number, from: Uint8Array, at: number, total: number): number {
    const { inside, w } = this
    inside.begin()
    const r = inside.inode(ino)
    // It was removed or emptied meanwhile, or has them already. Whoever waits looks again.
    if (w[r + I.MODE] === 0 || w[r + I.AUX] !== mark) return inside.abort(0)
    const size = inside.f[(r + I.SIZE) >> 1]!
    if (at + from.length > size || (total >= 0 && total !== size)) return inside.abort(-Errno.IO)
    if (inside.lacksRoom(ino)) return inside.abort(-Errno.NOSPC)
    inside.plan(Math.ceil(from.length / PAGE))
    inside.openInode(r)
    const errno = inside.copyIn(ino, from, at, size)
    if (errno !== 0) return inside.abort(errno)
    inside.freeReplaced()
    if (total >= 0) inside.set(r + I.AUX, 0)
    inside.dirtyInode(ino)
    return inside.end()
  }
  /** From now on a name that is missing in this directory may still come from the page. */
  awaitNames(path: string): number {
    this.actForSystem()
    const { inside } = this
    const found = newStat()
    const errno = this.stat(ROOT_INO, path, true, found)
    if (errno < 0) return errno
    inside.begin()
    const r = inside.inode(found.ino)
    inside.openNames()
    inside.set(r + I.MODE, this.w[r + I.MODE]! | ModeFlag.NAMES_COME)
    inside.dirtyInode(found.ino)
    return inside.end()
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
    if (ino >= COMPUTED) return this.computed!.pathOf(ino)
    let path = ""
    const result = this.inside.consistent(Head.NAMES, () => {
      path = ""
      for (let at = ino; at !== ROOT_INO; ) {
        const parent = this.w[this.inside.inode(at) + I.PARENT]!
        const d = this.entryOf(parent, at) || this.mountedOver(at)
        if (d === 0) return -Errno.NOENT
        path = `/${this.nameOf(d)}${path}`
        at = parent
      }
      return 0
    })
    return result < 0 ? result : path || "/"
  }
  /** The name of a directory that something is mounted on. Whoever worked in it before still does. */
  private mountedOver(directory: number): number {
    const row = volumesOf(this.w).map(mountRow).find((each) => this.w[each + MountField.COVERED] === directory)
    return row === undefined ? 0 : this.w[row + MountField.NAME]!
  }
  /** The directory above one that has an inode. */
  above(directory: number): number {
    return this.w[this.inside.inode(directory) + I.PARENT]!
  }
  /** One name of a file or directory, for people. It looks through all names, so it is for `/proc` only. */
  pathNow(ino: number): string | number {
    if (ino >= COMPUTED || this.typeOf(ino) === FileType.DIR) return this.pathOf(ino)
    const { w, at } = this
    let path: string | number = -Errno.NOENT
    const errno = this.inside.consistent(Head.NAMES, () => {
      path = -Errno.NOENT
      for (let d = 1; d < w[Head.DENTRY_HIGH]!; d++) {
        const r = at.dentry + d * D.WORDS
        if (w[r + D.PARENT] === 0 || w[r + D.CHILD] !== ino || (w[r + D.LENGTH]! & DentryFlag.GONE) !== 0) continue
        const above = this.pathOf(w[r + D.PARENT]!)
        path = typeof above === "number" ? above : `${above === "/" ? "" : above}/${this.nameOf(d)}`
        return 0
      }
      return 0
    })
    return errno < 0 ? errno : path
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
