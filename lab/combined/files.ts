/**
 * What the joined kernel needs from the file store beyond its interface: positions that processes share,
 * devices, directories to work in, and waits that stop one program instead of a whole Worker.
 */
import { BLOCK } from "../abi/calls.ts"
import { Whence } from "../abi/wire.ts"
import { Errno, FileType, newStat, OpenFlag, ROOT_INO, SOURCE_WORDS, type Stat } from "../files/src/store.ts"
import { Change } from "../files/src/shared/witness.ts"
import { COMPUTED, DentryField as D, DentryFlag, fileAt, FIRST_VOLUME, HandleField as H, Head, InodeField as I, type Layout, LOAD_NAMES, LOAD_ROOM, LoadField, LoadState, ModeFlag, MountField, PAGE } from "../files/src/shared/layout.ts"
import { mountRow, volumesOf } from "../files/src/shared/mounts.ts"
import { LockTaken } from "../files/src/shared/lock.ts"
import { cutToFit, MORE, SharedStore, SIZE_MOST, stepPages, UNKNOWN } from "../files/src/shared/shared-store.ts"
import { Askings, Waiter } from "../late/askings.ts"
import { OPEN_FILE } from "../late/open-file.ts"
import { FIRST_PROCESS_ROW, Questions } from "../late/questions.ts"
import { Condemned, type Handles } from "./kernel/kernel.ts"
import { MAX_FILES, MAX_PROCS, USER } from "./kernel/layout.ts"

/** Write at the handle's position, and move it. */
const AT_POSITION = -2
/** One call asks the disk for room this often. */
const ROOM_TRIES = 6
/** One call asks for the names of this many directories. More means that they don't fit in memory together. */
const NAME_TRIES = 4096
/** One read waits this often before it answers with the part that is there. */
const READ_TRIES = 32
/** What the store answers below this is no errno. */
const LOWEST_ERRNO = -4095
/** A table that is not the store's has no room. */
const TABLE_FULL = -100_004
/** The first and the longest pause between two looks for an answer, in milliseconds. */
const PAUSE_MS = 1
const LONGEST_PAUSE_MS = 16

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
  walk(dir: number, path: string, from: number, end: number, follow: boolean, depth: number): number
  pack(path: string, from: number, to: number): void
  leaf(parent: number, path: string, there: number): number
  add(parent: number, type: number, mode: number): number
  leafFrom: number
  leafTo: number
  leafIsDots(path: string): boolean
  clearPastEnd(ino: number, size: number, until: number): number
  lacksRoom(ino: number): boolean
  plan(pages: number): void
  copyIn(ino: number, from: Uint8Array, start: number, size: number): number
  copyOut(ino: number, into: Uint8Array, position: number): number
  freeReplaced(): void
  lacks(result: number): boolean
  withRoom(ino: number, change: () => number): number
  fetch(ino: number, count: number): number
  consistent(sequence: number, attempt: () => number): number
  cut(ino: number, size: number): number
  hasSource(ino: number, hash: Int32Array): boolean
  putSource(ino: number, hash: Int32Array): boolean
  dropSource(ino: number): void
  readSource(ino: number, into: Int32Array): void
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

/** What a new file has besides its mode. `source` stands for contents that are not in the store. */
interface More {
  readonly device?: number
  readonly source?: Int32Array
  readonly size?: number
}

export class Files extends SharedStore implements Handles {
  /** The process whose call may wait for the disk, or a `Waiter`. */
  waiter: number = Waiter.NOBODY
  private readonly askings = new Askings()
  /** Notes that this process waits for the disk Worker. */
  onWait: (slot: number) => void = () => {}
  /** What processes want from the page. */
  readonly questions: Questions
  private readonly inside: Inside

  constructor(memory: SharedArrayBuffer, at: Layout, lockAs: number) {
    super(memory, at, rowless(lockAs - 1) + 1, lockAs)
    this.inside = this as unknown as Inside
    this.questions = new Questions(this.w)
    this.loader = {
      load: (ino, first, count) => this.askPages(ino, first, count),
      names: (directory) => this.askPages(directory, LOAD_NAMES, 0),
      room: (pages) => this.askPages(0, LOAD_ROOM, pages),
    }
    this.onSync = () => this.askRoom()
    // The store would put a Worker that is being stopped to sleep, where Chromium needs two seconds to end it.
    this.lock.onRetired = () => {
      throw new Condemned("this Worker was told to stop")
    }
  }

  private readonly found = newStat()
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
    const { w } = this
    if (this.isLost) return -Errno.IO
    const at = this.loadRow(this.mustWait())
    const state = at + LoadField.STATE
    if (Atomics.load(w, state) === LoadState.ASKED && this.isAsked(state)) return BLOCK
    if (Atomics.load(w, state) === LoadState.DONE) {
      Atomics.store(w, state, LoadState.NONE)
      // A call that was cut short may have left the answer to a question of its own.
      const ours = w[at + LoadField.INODE] === ino && w[at + LoadField.FIRST] === first
      if (ours && w[at + LoadField.ERRNO] !== 0) return w[at + LoadField.ERRNO]!
    }
    if (first === LOAD_NAMES && ++this.asking.names[this.who]! > NAME_TRIES) return -Errno.NOMEM
    if (first === LOAD_ROOM && ++this.asking.room[this.who]! > ROOM_TRIES) return -Errno.NOSPC
    w[at + LoadField.INODE] = ino
    w[at + LoadField.FIRST] = first
    w[at + LoadField.COUNT] = count
    Atomics.store(w, state, LoadState.ASKED)
    this.asked++
    // Either `loseDisk` sees the question, or this sees that nobody will answer it.
    if (this.isLost) return -Errno.IO
    this.wakeDisk()
    if (this.isAsked(state)) return BLOCK
    Atomics.store(w, state, LoadState.NONE)
    return w[at + LoadField.ERRNO]!
  }
  /** No Worker sleeps for the disk, and the page does not look for its answer in a loop. Somebody has to be there who waits. */
  private mustWait(): number {
    if (this.waiter === Waiter.NOBODY) throw new Error("a call needs the disk, and nobody has said who waits")
    return this.waiter
  }
  /** Each process has a row for what it needs from the disk, and each Worker one for itself. */
  private loadRow(waiter: number): number {
    return Head.LOADS + (waiter < 0 ? this.lock.owner : FIRST_PROCESS_ROW + waiter) * LoadField.WORDS
  }
  private get who(): number {
    return this.waiter < 0 ? MAX_PROCS : this.waiter
  }
  /** Where to note what this call has asked for. */
  private get asking(): Askings {
    this.askings.any[this.who] = 1
    return this.askings
  }
  /** Notes who waits, and says whether the disk Worker has not answered yet. It may have before it could see who waits, and then it wakes nobody. */
  private isAsked(state: number): boolean {
    this.askings.any[this.who] = 1
    this.noteWait()
    return Atomics.load(this.w, state) === LoadState.ASKED
  }
  private wakeDisk(): void {
    Atomics.add(this.w, Head.DISK_WAKE, 1)
    Atomics.notify(this.w, Head.DISK_WAKE)
  }
  private noteWait(): void {
    if (this.waiter >= 0) this.onWait(this.waiter)
  }
  /** Changes that wait for the disk hold all pages. After a commit there is room again, or a reason why not. */
  private askRoom(): number {
    if (!this.isDurable) return -Errno.NOSPC
    this.mustWait()
    const { asking, who } = this
    const before = asking.ticket[who]!
    // Something else may have woken it. Only a commit can make room.
    if (before === 0 || this.reached(before)) {
      const errno = before === 0 ? 0 : this.syncResult()
      if (errno < 0) return errno
      if (++asking.room[who]! > ROOM_TRIES) return -Errno.NOSPC
      asking.ticket[who] = this.askSync()
    }
    this.noteWait()
    return this.reached(asking.ticket[who]!) ? this.syncResult() : BLOCK
  }
  /** Another process has this slot now. */
  greet(slot: number): void {
    this.askings.forget(slot)
    this.dropAnswer(slot)
    this.questions.withdraw(slot)
  }
  /** A call of this process that had to wait is over, whatever ended it. Most have settled this already. */
  callOver(slot: number): void {
    if (this.askings.any[slot] === 1) this.settleAsking(slot)
  }
  /** Programs seldom expect fewer bytes of a file than there are. So a read waits for all, unless they push each other out of memory. */
  protected override cutShort(done: number, errno: number): number {
    if (errno === BLOCK && ++this.asking.reads[this.who]! < READ_TRIES) return BLOCK
    return done > 0 ? done : errno
  }

  /**
   * Work of the Worker itself, or of the page. `work` is done again until it need not wait, neither for the disk nor, on
   * the page, for the lock. In between others run, so it says for whom it acts each time, and what it finds out is only
   * right within one go. It looks by the clock: WebKit loses some wake-ups.
   */
  async patient(work: () => number): Promise<number> {
    // One at a time: all of them have the same row.
    const before = this.lastPatient
    let done = (): void => {}
    this.lastPatient = new Promise((resolve) => (done = resolve))
    await before
    try {
      for (let ms = PAUSE_MS; ; ms = Math.min(2 * ms, LONGEST_PAUSE_MS)) {
        const { asked } = this
        const result = this.once(work)
        if (result !== BLOCK) {
          if (this.mayReap) await this.reapLater()
          return result
        }
        // It got on. What it needed for that must not leave again before it looks.
        if (this.asked !== asked) ms = PAUSE_MS
        await new Promise((resolve) => setTimeout(resolve, ms))
      }
    } finally {
      done()
    }
  }
  private once(work: () => number): number {
    this.waiter = Waiter.OWN
    try {
      return this.waited(work())
    } catch (error) {
      if (error instanceof LockTaken) return BLOCK
      throw error
    } finally {
      this.waiter = Waiter.NOBODY
    }
  }
  private lastPatient: Promise<void> = Promise.resolve()
  /** How often anybody here has asked for pages or names. */
  private asked = 0

  // ---- Waiting for the page ----

  /** The directory of the name that the last lookup did not know. */
  private unknownIn = 0
  /** The page may know more about the packed name, unless it has said already that there is no such name. */
  protected override unknown(parent: number): number {
    const { waiter } = this
    // The host itself never waits for the page.
    if (waiter < 0) return -Errno.NOENT
    this.unknownIn = parent
    const answer = this.questions.answerFor(waiter, this.identityOf(parent), this.inside.nameHash)
    if (answer === 0) return UNKNOWN
    this.asking.told[waiter] = 1
    return answer
  }
  /** A call that sets `waiter` first is over, or it has to wait and answers `BLOCK`. */
  waited(result: number): number {
    const { waiter, who } = this
    if (waiter === Waiter.NOBODY) return result
    const answer = result < LOWEST_ERRNO ? this.meant(waiter, result) : result
    this.waiter = Waiter.NOBODY
    if (answer !== BLOCK && this.askings.any[who] === 1) this.settleAsking(waiter)
    return answer
  }
  private meant(waiter: number, result: number): number {
    if (result === UNKNOWN) return this.askName(waiter)
    return result === OPEN_FILE ? -Errno.ACCES : result
  }
  private settleAsking(waiter: number): void {
    const who = waiter < 0 ? MAX_PROCS : waiter
    if (this.askings.told[who] === 1) this.questions.withdraw(waiter)
    this.askings.forget(who)
    this.dropAnswer(waiter)
  }
  /** What the disk has answered was for a call that is over. */
  private dropAnswer(waiter: number): void {
    Atomics.compareExchange(this.w, this.loadRow(waiter) + LoadField.STATE, LoadState.DONE, LoadState.NONE)
  }
  private askName(slot: number): number {
    const { inside, unknownIn } = this
    const name = String.fromCharCode(...inside.nameBytes.subarray(0, inside.nameLength))
    return this.questions.ask(slot, unknownIn, this.identityOf(unknownIn), inside.nameHash, { name }) || -Errno.NOENT
  }
  /** `BLOCK` until the page has brought these contents of a file, or why it could not. */
  askContents(slot: number, ino: number, source: Int32Array): number {
    return this.questions.ask(slot, ino, this.identityOf(ino), source[0]!, { source }) || -Errno.IO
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
  get f64(): Float64Array {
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
    return this.read(handle, into.length > LONGEST_READ ? into.subarray(0, LONGEST_READ) : into, from)
  }

  /** Write at the position, or at the end with `O_APPEND`, and move the position in the same change. With `to` it stays, and the bytes go there. */
  writeNext(handle: number, from: Uint8Array, to = AT_POSITION): number {
    const most = stepPages(this.at) * PAGE
    const part = from.length > most ? from.subarray(0, most) : from
    return this.writeWithRoom(handle, () => this.writeOne(handle, part, to))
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
    inside.takeTime()
    inside.touch(ino)
    this.tellOpen(Change.WRITTEN, ino, handle)
    inside.end()
    return from.length
  }

  // ---- Names and nodes ----

  /**
   * A number that stands for a file for as long as it exists, whatever row it has. Volumes in memory count for themselves,
   * so theirs are below zero.
   */
  identityOf(ino: number): number {
    const file = fileAt(this.w, this.at, ino)
    return this.volumeOf(ino) === FIRST_VOLUME ? file : -file
  }
  /** The number of a device. */
  deviceOf(ino: number): number {
    return this.w[this.inside.inode(ino) + I.AUX]!
  }
  /** Whether this is a file whose contents are not in the store. */
  isElsewhere(ino: number): boolean {
    return ino < COMPUTED && this.typeOf(ino) === FileType.FILE && this.w[this.inside.inode(ino) + I.AUX] !== 0
  }
  /** Inside a change: what stands for the contents of such a file. */
  sourceAt(ino: number): Int32Array | undefined {
    if (!this.isElsewhere(ino)) return undefined
    const source = new Int32Array(SOURCE_WORDS)
    this.inside.readSource(ino, source)
    return source
  }
  /** The same at any other time. */
  sourceOf(ino: number): Int32Array | undefined {
    if (!this.isElsewhere(ino)) return undefined
    this.inside.begin()
    const source = this.sourceAt(ino)
    this.inside.abort(0)
    return source
  }
  typeOf(ino: number): number {
    return ino >= COMPUTED ? this.computed!.typeOf(ino) : this.w[this.inside.inode(ino) + I.MODE]! >>> 16
  }
  /**
   * A change of other tables that looks up a path. It is made again when names of the way had to come from the disk. When
   * those tables are full, the disk can't help, whatever errno says so.
   */
  withNames(change: () => number): number {
    const result = this.inside.withRoom(0, () => {
      const errno = change()
      return errno === -Errno.NOSPC ? TABLE_FULL : errno
    })
    return result === TABLE_FULL ? -Errno.NOSPC : result
  }
  /** A file that names a row of the kernel's tables, such as a socket. `attach` runs in the same change and answers the row, or what went wrong. */
  node(dir: number, path: string, type: number, mode: number, attach: (ino: number) => number): number {
    const { inside } = this
    return inside.withRoom(0, () => {
      inside.begin()
      const parent = inside.parentOf(dir, path)
      if (parent < 0) return inside.abort(parent)
      if (inside.leafIsDots(path)) return inside.abort(-Errno.EXIST)
      const there = inside.leaf(parent, path, Errno.EXIST)
      if (there !== 0) return inside.abort(there < 0 ? there : -Errno.EXIST)
      // A slash at the end asks for a directory.
      if (inside.leafTo < path.length) return inside.abort(-Errno.NOENT)
      const ino = inside.add(parent, type, mode)
      const row = ino < 0 ? ino : attach(ino)
      if (row < 0) return inside.abort(row)
      inside.set(inside.inode(ino) + I.AUX, row)
      return inside.end()
    })
  }
  /** A device. When something has that name already, it stays. */
  device(path: string, rdev: number): number {
    const errno = this.make(path, FileType.CHAR, 0o666, { device: rdev })
    return errno === -Errno.EXIST ? 0 : errno
  }
  /**
   * The file of a program of the system image. Only what stands for its contents is in the store, with its size and mode.
   * One of another version changes in the row that it has, in one step. What somebody else has put there stays, also a link.
   */
  imageFile(path: string, source: Int32Array, size: number): number {
    return this.inside.withRoom(0, () => this.imageFileStep(path, source, size))
  }
  private imageFileStep(path: string, source: Int32Array, size: number): number {
    const { inside } = this
    this.actForSystem()
    inside.begin()
    const ino = inside.walk(ROOT_INO, path, 0, path.length, false, 0)
    if (ino === -Errno.NOENT) return this.newFile(path, FileType.FILE, 0o755 | ModeFlag.OF_IMAGE, { source, size })
    if (ino < 0) return inside.abort(ino)
    if (!this.isOfImage(ino)) return inside.abort(0)
    // Somebody may have begun to copy the old contents in.
    const errno = inside.cut(ino, 0)
    if (errno === MORE) return inside.pauseStep()
    if (errno < 0) return inside.abort(errno)
    if (!inside.putSource(ino, source)) return inside.abort(-Errno.NOSPC)
    inside.setFloat(inside.inode(ino) + I.SIZE, size)
    return inside.end()
  }
  /** Take a name away, when it is a program of the system image and `isKnown` does not know its contents any more. */
  dropImageFile(path: string, isKnown: (source: Int32Array) => boolean): number {
    const { inside } = this
    this.actForSystem()
    inside.begin()
    const ino = inside.walk(ROOT_INO, path, 0, path.length, false, 0)
    const isOld = ino >= 0 && this.isOfImage(ino) && !isKnown(this.sourceAt(ino)!)
    inside.abort(0)
    return isOld ? this.unlink(ROOT_INO, path) : Math.min(0, ino)
  }
  /** All names in a directory, or -errno. */
  namesIn(path: string): string[] | number {
    this.actForSystem()
    const handle = this.open(ROOT_INO, path, OpenFlag.DIRECTORY, 0)
    if (handle < 0) return handle
    const names: string[] = []
    const errno = this.readdir(handle, 0, (name) => names.push(name) > 0)
    this.close(handle)
    return errno < 0 ? errno : names
  }
  /** Inside a change. Not one that a program has written to since. */
  private isOfImage(ino: number): boolean {
    return ino < COMPUTED && (this.w[this.inside.inode(ino) + I.MODE]! & ModeFlag.OF_IMAGE) !== 0 && this.isElsewhere(ino)
  }
  /** `work` needs no pages, so a full disk is no reason to refuse it. */
  withoutRoom(work: () => number): number {
    this.needsNoRoom = true
    try {
      return work()
    } finally {
      this.needsNoRoom = false
    }
  }
  /** A file whose contents the page brings when they are first wanted. All else about it is right from the start. */
  pend(path: string, source: Int32Array, size: number, mode = 0o644): number {
    return this.make(path, FileType.FILE, mode, size > 0 ? { source, size } : {})
  }
  /** A new file that is whole at once. */
  private make(path: string, type: number, mode: number, more: More): number {
    return this.inside.withRoom(0, () => {
      this.actForSystem()
      this.inside.begin()
      return this.newFile(path, type, mode, more)
    })
  }
  /** Inside a change, which it ends. */
  private newFile(path: string, type: number, mode: number, { device = 0, source, size = 0 }: More): number {
    const { inside } = this
    const parent = inside.parentOf(ROOT_INO, path)
    if (parent < 0) return inside.abort(parent)
    const there = inside.leaf(parent, path, Errno.EXIST)
    if (there !== 0) return inside.abort(there < 0 ? there : -Errno.EXIST)
    // As with `makeDirs`, it belongs to whoever has the directory.
    this.actForOwner(parent)
    const ino = inside.add(parent, type, mode)
    if (ino < 0) return inside.abort(ino)
    const r = inside.inode(ino)
    inside.setFloat(r + I.SIZE, size)
    if (device !== 0) inside.set(r + I.AUX, device)
    if (source && !inside.putSource(ino, source)) return inside.abort(-Errno.NOSPC)
    return inside.end()
  }
  private actForOwner(ino: number): void {
    const r = this.inside.inode(ino)
    this.actFor(this.w[r + I.UID]!, this.w[r + I.GID]!)
  }
  /**
   * Give a file the contents that `source` stands for. Only with the last step they count, so nobody sees a part of them.
   * `BLOCK` when the disk has to make room. The same call then goes on where it was.
   */
  fillContents(ino: number, source: Int32Array, bytes: Uint8Array): number {
    const { inside, who, asking } = this
    const file = this.identityOf(ino)
    if (asking.file[who] !== file) asking.filled[who] = 0
    asking.file[who] = file
    const step = stepPages(this.at) * PAGE
    for (;;) {
      const from = asking.filled[who]!
      const isLast = from + step >= bytes.length
      const errno = inside.withRoom(ino, () => this.fillStep(ino, source, bytes.subarray(from, from + step), from, isLast ? bytes.length : -1))
      if (errno === BLOCK) return BLOCK
      asking.filled[who] = isLast || errno !== 0 ? 0 : from + step
      if (errno !== 0 || isLast) return errno
    }
  }
  /** `total` is how many bytes there were when these are the last ones. */
  private fillStep(ino: number, source: Int32Array, from: Uint8Array, at: number, total: number): number {
    const { inside } = this
    inside.begin()
    const r = inside.inode(ino)
    // It was removed or emptied meanwhile, or has them already. Whoever waits looks again.
    if (!inside.hasSource(ino, source)) return inside.abort(0)
    const size = inside.f[(r + I.SIZE) >> 1]!
    if (at + from.length > size || (total >= 0 && total !== size)) return inside.abort(-Errno.IO)
    if (inside.lacksRoom(ino)) return inside.abort(-Errno.NOSPC)
    inside.plan(Math.ceil(from.length / PAGE))
    inside.openInode(r)
    const errno = inside.copyIn(ino, from, at, size)
    if (errno !== 0) return inside.abort(errno)
    inside.freeReplaced()
    if (total >= 0) inside.dropSource(ino)
    inside.dirtyInode(ino)
    return inside.end()
  }
  /**
   * Keep a pending file in memory while its contents are on the way, or `fillContents` would no longer find it. A handle, or 0
   * when the row has something else by now or the file has its contents.
   */
  hold(ino: number, source: Int32Array): number {
    const { inside } = this
    inside.begin()
    if (!inside.hasSource(ino, source)) return inside.abort(0)
    const handle = inside.newHandle(ino, OpenFlag.PATH, this.owner)
    if (handle === 0) return inside.abort(-Errno.NFILE)
    inside.end()
    return handle
  }
  /** From now on a name that is missing in this directory may still come from the page. */
  awaitNames(path: string): number {
    return this.inside.withRoom(0, () => this.awaitNamesStep(path))
  }
  private awaitNamesStep(path: string): number {
    const { inside } = this
    this.actForSystem()
    inside.begin()
    const ino = inside.walk(ROOT_INO, path, 0, path.length, true, 0)
    if (ino < 0) return inside.abort(ino)
    if (ino >= COMPUTED || this.typeOf(ino) !== FileType.DIR) return inside.abort(-Errno.NOTDIR)
    const r = inside.inode(ino)
    inside.openNames()
    inside.set(r + I.MODE, this.w[r + I.MODE]! | ModeFlag.NAMES_COME)
    inside.dirtyInode(ino)
    return inside.end()
  }
  /** 0, or why it could not be made. A new directory belongs to the owner of the one that it is in, for whom the caller acts from then on. */
  makeDirs(path: string): number {
    this.actForSystem()
    for (let end = path.indexOf("/", 1); end >= 0; end = path.indexOf("/", end + 1)) {
      const errno = this.makeDir(path.slice(0, end))
      if (errno < 0) return errno
    }
    return this.makeDir(path)
  }
  private makeDir(path: string): number {
    const { found } = this
    const made = this.mkdir(ROOT_INO, path, 0o755)
    if (made < 0 && made !== -Errno.EXIST) return made
    const errno = this.stat(ROOT_INO, path, true, found)
    if (errno === 0) this.actFor(found.uid, found.gid)
    return errno
  }
  /** A directory in which programs can write. */
  giveDir(path: string): number {
    const errno = this.makeDirs(path)
    if (errno < 0 || this.uid === USER) return errno
    this.actForSystem()
    return this.chown(ROOT_INO, path, USER, USER)
  }
  /** Create or replace a whole file. An error names what went wrong. */
  async put(path: string, bytes: Uint8Array, mode = 0o644): Promise<void> {
    const handle = await this.patient(() => this.openToPut(path, mode))
    if (handle < 0) throw new Error(`${path}: ${handle}`)
    let n = 0
    for (let at = 0; at < bytes.length && n >= 0; at += n) n = await this.patient(() => this.write(handle, bytes.subarray(at), at))
    await this.patient(() => this.close(handle))
    if (n < 0) throw new Error(`${path}: ${n}`)
  }
  private openToPut(path: string, mode: number): number {
    return this.makeDirs(path.slice(0, path.lastIndexOf("/")) || "/") || this.open(ROOT_INO, path, OpenFlag.CREAT | OpenFlag.WRITE | OpenFlag.TRUNC, mode)
  }
  /** The same at once, for a store without a disk. */
  putNow(path: string, bytes: Uint8Array, mode = 0o644): void {
    const handle = this.openToPut(path, mode)
    if (handle < 0) throw new Error(`${path}: ${handle}`)
    let n = 0
    for (let at = 0; at < bytes.length && n >= 0; at += n) n = this.write(handle, bytes.subarray(at), at)
    this.close(handle)
    if (n < 0) throw new Error(`${path}: ${n}`)
  }

  /** What a path from the top leads to, while another path is looked up. As there, the answer can be one that is no errno. */
  leadsTo(path: string): number {
    return this.inside.walk(ROOT_INO, path, 0, path.length, true, 1)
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
