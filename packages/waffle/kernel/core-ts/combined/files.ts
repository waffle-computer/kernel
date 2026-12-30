/**
 * What the joined kernel needs from the file store beyond its interface: positions that processes share,
 * devices, directories to work in, and waits that stop one program instead of a whole Worker.
 */
import { BLOCK } from "../../abi/calls.ts"
import { Whence } from "../../abi/wire.ts"
import { Errno, FileType, newStat, OpenFlag, ROOT_INO, SOURCE_WORDS, type Stat, May, OUTSIDE } from "../../tables/files.ts"
import { Change } from "../../tables/watches.ts"
import { COMPUTED, DentryField as D, DentryFlag, Durable, fileAt, FIRST_VOLUME, HandleField as H, Head, InodeField as I, LOAD_NAMES, LOAD_ROOM, LoadField, LoadState, ModeFlag, MountField, NAME_REMOVED, PAGE, ROOM_TRIES } from "../../tables/store.ts"
import { mountRow, volumesOf } from "../../tables/mounts.ts"
import { LockTaken } from "../../tables/lock.ts"
import { UNKNOWN, Who } from "../files/src/shared/lookup.ts"
import { cutToFit, isUnfinished, MORE, SharedStore, SIZE_MOST, stepPages } from "../files/src/shared/shared-store.ts"
import { Askings } from "../late/askings.ts"
import { Waiter } from "../../worker/task/unfinished.ts"
import { OPEN_FILE } from "../late/open-file.ts"
import { Questions } from "../late/questions.ts"
import { Condemned } from "../../tables/process.ts"
import type { Handles } from "./kernel/kernel.ts"
import { MAX_FILES, USER } from "../../tables/layout.ts"
import { FIRST_PROCESS_LOAD, type KernelLayout } from "../../tables/memory.ts"

/** Set in a mode when anybody may start the file. */
const STARTABLE = 0o111
/** Where a mode has the rights of each class. */
enum Rights {
  OWNER = 6,
  GROUP = 3,
  OTHERS = 0,
}
/** Write at the handle's position, and move it. */
const AT_POSITION = -2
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

/** The owner of a handle is a row plus one. Those that a Worker has for itself name rows that do not exist. */
const rowless = (worker: number): number => MAX_FILES + worker

/** What a new file has besides its mode. `source` stands for contents that are not in the store. */
interface More {
  readonly device?: number
  readonly source?: Int32Array
  readonly size?: number
}

export class Files extends SharedStore implements Handles {
  /** The process whose call may wait for the disk, or a `Waiter`. */
  waiter: number = Waiter.NOBODY
  private readonly askings: Askings
  /** Notes that this process waits for the disk Worker and returns its wake word. */
  onWait: (slot: number) => number = () => 0
  private notified: number = Waiter.NOBODY
  private wakeAt = 0
  /** What processes want from the page. */
  readonly questions: Questions

  constructor(memory: SharedArrayBuffer, at: KernelLayout, lockAs: number) {
    super(memory, at, rowless(lockAs - 1) + 1, lockAs)
    this.askings = new Askings(at.processes)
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
  /** `self` is the process that `/proc/self` stands for, or -1. */
  override actFor(uid: number, gid: number, self = -1): void {
    super.actFor(uid, gid)
    this.paths.who[Who.SELF] = self
  }
  get self(): number {
    return this.paths.who[Who.SELF]!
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
    if (this.isAsked(state, true) || this.waiter === Waiter.OWN) return BLOCK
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
    return Head.LOADS + (waiter < 0 ? this.lock.owner : FIRST_PROCESS_LOAD + waiter) * LoadField.WORDS
  }
  private get who(): number {
    return this.askings.of(this.waiter)
  }
  /** Where to note what this call has asked for. */
  private get asking(): Askings {
    this.askings.any[this.who] = 1
    return this.askings
  }
  /** Notes who waits, and says whether the disk Worker has not answered yet. It may have before it could see who waits, and then it wakes nobody. */
  private isAsked(state: number, posted = false): boolean {
    this.askings.any[this.who] = 1
    const wake = this.noteWait()
    // A previous Worker may have stopped before the wake. Only a retry in the same wait can count on ours.
    if (posted || wake === undefined || this.notified !== this.waiter || this.wakeAt !== wake) {
      this.wakeDisk()
      this.notified = this.waiter
      this.wakeAt = wake ?? 0
    }
    return Atomics.load(this.w, state) === LoadState.ASKED
  }
  private wakeDisk(): void {
    Atomics.add(this.w, Head.DISK_WAKE, 1)
    Atomics.notify(this.w, Head.DISK_WAKE)
  }
  private noteWait(): number | undefined {
    if (this.waiter >= 0) return this.onWait(this.waiter)
    return undefined
  }
  /** Changes that wait for the disk hold all pages. After a commit there is room again, or a reason why not. */
  private askRoom(): number {
    if (this.w[Head.DURABLE] === Durable.NO) return -Errno.NOSPC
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
    return this.waiter !== Waiter.OWN && this.reached(asking.ticket[who]!) ? this.syncResult() : BLOCK
  }
  /** Another process has this slot now. */
  greet(slot: number): void {
    this.askings.forget(slot)
    this.dropAnswer(slot)
    this.questions.forget(slot)
  }
  /** A call of this process that had to wait is over, whatever ended it. */
  callOver(slot: number): void {
    if (this.askings.any[slot] === 1) this.settleAsking(slot)
    this.questions.withdraw(slot)
  }
  /** Programs seldom expect fewer bytes of a file than there are. So a read waits for all, unless they push each other out of memory. */
  protected override cutShort(done: number, errno: number): number {
    if (errno === BLOCK && ++this.asking.reads[this.who]! < READ_TRIES) return BLOCK
    return done > 0 ? done : errno
  }

  /**
   * Work of the Worker itself, or of the page. `work` is done again until it need not wait, neither for the disk nor, on
   * the page, for the lock. In between others run, so it says for whom it acts each time, and what it finds out is only
   * right within one go. That is why it begins anew also when the disk answers at once. It looks by the clock: WebKit
   * loses some wake-ups.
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
        const result = await this.whenFree(work)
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
  /** Does `work` as soon as nobody else has the lock. */
  private async whenFree(work: () => number): Promise<number> {
    return this.once(work) ?? this.lock.again(() => this.once(work))
  }
  /** Undefined when somebody else has the lock. */
  private once(work: () => number): number | undefined {
    this.waiter = Waiter.OWN
    try {
      return this.waited(work())
    } catch (error) {
      if (error instanceof LockTaken) return undefined
      throw error
    } finally {
      this.waiter = Waiter.NOBODY
    }
  }
  private lastPatient: Promise<void> = Promise.resolve()
  /** How often anybody here has asked for pages or names. */
  protected asked = 0

  // ---- Waiting for the page ----

  /** The directory of the name that the last lookup did not know. */
  private unknownIn = 0
  /** The page may know more about the packed name, unless it has said already that there is no such name. */
  protected override unknown(parent: number): number {
    const { waiter } = this
    // The quick way asks first, and then the call is made again by somebody who can wait.
    if (waiter === Waiter.NOBODY) return UNKNOWN
    // The host itself never waits for the page.
    if (waiter < 0) return -Errno.NOENT
    this.unknownIn = parent
    const answer = this.questions.answerFor(waiter, this.identityOf(parent), this.paths.who[Who.NAME_HASH]!)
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
    if (answer === BLOCK) return answer
    this.questions.goesOn()
    if (this.askings.any[who] === 1) this.settleAsking(waiter)
    return answer
  }
  private meant(waiter: number, result: number): number {
    if (result === UNKNOWN) return this.askName(waiter)
    // Whoever knows the files there stands in front of the call, and takes over now. For all others there is no such call.
    if (result === OUTSIDE) return -Errno.NOTSUP
    return result === OPEN_FILE ? -Errno.ACCES : result
  }
  private settleAsking(waiter: number): void {
    const who = this.askings.of(waiter)
    if (this.askings.told[who] === 1) this.questions.withdraw(waiter)
    this.askings.forget(who)
    this.dropAnswer(waiter)
  }
  /** What the disk has answered was for a call that is over. */
  private dropAnswer(waiter: number): void {
    if (this.notified === waiter) this.notified = Waiter.NOBODY
    Atomics.compareExchange(this.w, this.loadRow(waiter) + LoadField.STATE, LoadState.DONE, LoadState.NONE)
  }
  private askName(slot: number): number {
    const { unknownIn, paths } = this
    const name = String.fromCharCode(...new Uint8Array(paths.name.buffer, 0, paths.who[Who.NAME_LENGTH]))
    return this.questions.ask(slot, unknownIn, this.identityOf(unknownIn), paths.who[Who.NAME_HASH]!, { name }) || -Errno.NOENT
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
    return this.w[Head.DURABLE] === Durable.DISK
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

  // Inside changes of the kernel, see `Handles`.
  private isReleasing = false
  release(handle: number): void {
    this.isReleasing = true
    this.releaseHandle(handle)
  }
  inodeOf(handle: number): number {
    return this.handleInode(handle)
  }
  settle(): void {
    if (!this.isReleasing) return
    this.isReleasing = false
    this.finish()
    if (this.mayReap) this.reapStep()
    this.tellIfChanged()
  }
  /** Of a change that released something too, as when a process goes to work in another directory, nothing is left for `settle`. */
  override end(): number {
    this.isReleasing = false
    return super.end()
  }
  forgetChange(): void {
    this.isReleasing = false
    this.fresh()
  }
  /** What the holder of the lock left half done is undone or finished, and a file that was being freed is freed. */
  mend(): number {
    this.isReleasing = false
    const undone = this.repair()
    this.tellIfChanged()
    return undone
  }
  /** Handles without a row that this Worker had, as for a script that it was about to start. */
  orphansOf(worker: number): number[] {
    return this.handles().flatMap(({ handle, row }) => (row === rowless(worker) ? [handle] : []))
  }
  private positionAt(handle: number): number {
    return (this.at.handle + handle * H.WORDS + H.POSITION) >> 1
  }
  position(handle: number): number {
    return this.f[this.positionAt(handle)]!
  }
  /** Moves the position, and answers where it is now. `shared` as in `readNext`. */
  seek(handle: number, offset: number, whence: number, shared: boolean): number {
    if (whence < Whence.SET || whence > Whence.END) return -Errno.INVAL
    if (offset === 0 && whence === Whence.CUR) return this.position(handle)
    if (shared) this.enter()
    const to = this.seekBase(handle, whence) + offset
    const isPlace = to >= 0 && to <= SIZE_MOST
    if (isPlace) this.f[this.positionAt(handle)] = to
    if (shared) this.lock.drop()
    return isPlace ? to : -Errno.INVAL
  }
  /** Where an offset from `whence` counts from. */
  seekBase(handle: number, whence: number): number {
    if (whence === Whence.SET) return 0
    return whence === Whence.CUR ? this.position(handle) : this.size(handle)
  }
  /** For a file whose `size` bytes are elsewhere: from where to read up to `most` of them. It moves the position. */
  advance(handle: number, size: number, most: number, shared: boolean): number {
    if (shared) this.enter()
    const at = this.positionAt(handle)
    const from = this.f[at]!
    const n = Math.min(size - from, most)
    if (n > 0) this.f[at] = from + n
    if (shared) this.lock.drop()
    return from
  }
  /** `O_APPEND` can be switched on and off. Inside a change of the kernel. */
  setAppend(handle: number, on: boolean): void {
    const at = this.at.handle + handle * H.WORDS + H.FLAGS
    const flags = this.w[at]! & ~OpenFlag.APPEND
    this.set(at, on ? flags | OpenFlag.APPEND : flags)
  }

  /**
   * Read at the position and move it. `shared`: another process or thread may do so at the same time, or look at `into`. A position that others
   * move under the lock is moved under the lock by everybody, or a seek could be lost. Without the lock this may still come
   * after the Worker was told to stop, so the kernel keeps the file open until then, see `staysOpen` there.
   */
  readNext(handle: number, into: Uint8Array, shared: boolean): number {
    const target = into.length > LONGEST_READ ? into.subarray(0, LONGEST_READ) : into
    if (shared) return this.readShared(handle, target)
    const at = this.positionAt(handle)
    const from = this.f[at]!
    const n = this.read(handle, target, from)
    if (n > 0) this.f[at] = from + n
    return n
  }
  private readShared(handle: number, into: Uint8Array): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    const at = this.positionAt(handle)
    for (;;) {
      this.enter()
      const from = this.f[at]!
      const n = this.copyOut(ino, into, from)
      const { cold } = this
      if (cold < 0) this.f[at] = from + n
      this.lock.drop()
      if (cold < 0) {
        if (this.hears(Change.READ) && n > 0) this.tellRead(handle, ino)
        return this.stepAsideAfter(n)
      }
      const errno = this.fetch(ino, Math.ceil((from + into.length) / PAGE) - cold)
      if (errno < 0) return errno
    }
  }

  /** Read at `from` and leave the position alone. */
  readAt(handle: number, into: Uint8Array, from: number): number {
    return this.read(handle, into.length > LONGEST_READ ? into.subarray(0, LONGEST_READ) : into, from)
  }
  /** `readAt` for when others can look at `into` meanwhile. */
  readAtWatched(handle: number, into: Uint8Array, from: number): number {
    return this.readWatched(handle, into.subarray(0, LONGEST_READ), from)
  }

  /** Write at the position, or at the end with `O_APPEND`, and move the position in the same change. With `to` it stays, and the bytes go there. */
  writeNext(handle: number, from: Uint8Array, to = AT_POSITION): number {
    const most = stepPages(this.at) * PAGE
    const part = from.length > most ? from.subarray(0, most) : from
    return this.stepAsideAfter(this.withRoom(this.handleInode(handle), this.writeOne, handle, part, to))
  }
  /** The store's `writeStep`, with a position that is read and moved under the lock. */
  private writeOne(handle: number, all: Uint8Array, position: number): number {
    const ino = this.handleInode(handle)
    if (ino === 0) return -Errno.BADF
    if (all.length === 0) return 0
    this.begin()
    if (this.lacksRoom(ino)) return this.abort(-Errno.NOSPC)
    this.plan(Math.ceil(all.length / PAGE))
    const r = this.inode(ino)
    const h = this.at.handle + handle * H.WORDS
    const size = this.f[(r + I.SIZE) >> 1]!
    const place = position === AT_POSITION ? this.f[(h + H.POSITION) >> 1]! : position
    const start = (this.w[h + H.FLAGS]! & OpenFlag.APPEND) !== 0 ? size : place
    const from = cutToFit(all, start)
    if (from.length === 0) return this.abort(-Errno.FBIG)
    this.openInode(r)
    const errno = (start > size ? this.clearPastEnd(ino, size, start) : 0) || this.copyIn(ino, from, start, size)
    if (errno !== 0) return this.abort(errno)
    this.freeReplaced()
    if (start + from.length > size) this.setFloat(r + I.SIZE, start + from.length)
    if (position === AT_POSITION) this.setFloat(h + H.POSITION, start + from.length)
    this.takeTime()
    this.touch(ino)
    this.tellOpen(Change.WRITTEN, ino, handle)
    this.end()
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
  /** Where a path begins at an open file that is in a directory outside of the tables: that directory, or 0. `handle` is the one of its row. */
  outsideFrom(file: number, handle: number): number {
    const { paths } = this
    const ino = this.inoOf(handle)
    if (!paths.isOutside(ino)) return 0
    paths.outside.from = file
    return ino
  }
  /** Whether this is a file whose contents are not in the store. */
  isElsewhere(ino: number): boolean {
    return ino < COMPUTED && this.typeOf(ino) === FileType.FILE && this.w[this.inode(ino) + I.AUX] !== 0
  }
  /** Inside a change: what stands for the contents of such a file. */
  sourceAt(ino: number): Int32Array | undefined {
    if (!this.isElsewhere(ino)) return undefined
    const source = new Int32Array(SOURCE_WORDS)
    this.readSource(ino, source)
    return source
  }
  /** The same at any other time. */
  sourceOf(ino: number): Int32Array | undefined {
    if (!this.isElsewhere(ino)) return undefined
    this.begin()
    const source = this.sourceAt(ino)
    this.abort(0)
    return source
  }
  typeOf(ino: number): number {
    return this.typeAt(ino)
  }
  /** Whether the program in the file that `stat` describes may be started. That takes no right to read it. */
  mayRun(stat: Stat): boolean {
    return stat.type === FileType.FILE && stat.row < COMPUTED && this.mayUse(stat, May.SEARCH)
  }
  /**
   * Whether the caller has all the rights in `wanted` to what has this mode and owner. Root has them, but can only start a
   * program that anybody may start. It is asked of the look itself: the row can be another file's by now.
   */
  mayUse({ type, mode, uid, gid }: Pick<Stat, "type" | "mode" | "uid" | "gid">, wanted: number): boolean {
    if (this.uid === 0) return !(wanted & May.SEARCH) || type === FileType.DIR || (mode & STARTABLE) !== 0
    const others = gid === this.paths.who[Who.GID] ? Rights.GROUP : Rights.OTHERS
    return ((mode >> (uid === this.uid ? Rights.OWNER : others)) & wanted) === wanted
  }
  /**
   * A change of other tables that looks up a path. It is made again when names of the way had to come from the disk. When
   * those tables are full, the disk can't help, whatever errno says so.
   */
  withNames(change: () => number): number {
    const result = this.withRoom(0, () => {
      const errno = change()
      return errno === -Errno.NOSPC ? TABLE_FULL : errno
    }, undefined)
    return result === TABLE_FULL ? -Errno.NOSPC : result
  }
  /** Whether such a change found that names have to come first. */
  wantsNames(result: number): boolean {
    return isUnfinished(result)
  }
  /** A file that names a row of the kernel's tables, such as a socket. `attach` runs in the same change and answers the row, or what went wrong. */
  node(dir: number, path: string, type: number, mode: number, attach: (ino: number) => number): number {
    return this.withRoom(0, () => this.nodeStep(dir, path, type, mode, attach), undefined)
  }
  private nodeStep(dir: number, path: string, type: number, mode: number, attach: (ino: number) => number): number {
    this.begin()
    const parent = this.placeForOther(dir, path)
    if (parent < 0) return this.abort(parent)
    const ino = this.add(parent, type, mode)
    const row = ino < 0 ? ino : attach(ino)
    if (row < 0) return this.abort(row)
    this.set(this.inode(ino) + I.AUX, row)
    return this.end()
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
    return this.withRoom(0, this.imageFileStep, path, source, size)
  }
  private imageFileStep(path: string, source: Int32Array, size: number): number {
    this.actForSystem()
    this.begin()
    const ino = this.find(ROOT_INO, path, false)
    if (ino === -Errno.NOENT) return this.newFile(path, FileType.FILE, 0o755 | ModeFlag.OF_IMAGE, { source, size })
    if (ino < 0) return this.abort(ino)
    if (!this.isOfImage(ino)) return this.abort(0)
    // From the first step on its contents are elsewhere, so nobody takes a part of the old ones for the program.
    if (!this.putSource(ino, source)) return this.abort(-Errno.NOSPC)
    // The old contents may be here: main's kernel has read them, or somebody has begun to copy them in.
    if (this.dropContents(ino) === MORE) return this.imageFileRest(ino, source, size)
    this.setFloat(this.inode(ino) + I.SIZE, size)
    return this.end()
  }
  /** One step of it. `shorten` takes the file for changed by somebody, and it would be no program of the system image any more. */
  private dropContents(ino: number): number {
    const result = this.shorten(ino, 0)
    const mode = this.inode(ino) + I.MODE
    this.set(mode, this.w[mode]! | ModeFlag.OF_IMAGE)
    return result
  }
  /** The other steps for one that has many pages. A handle keeps the file, because its name can mean another one by now. */
  private imageFileRest(ino: number, source: Int32Array, size: number): number {
    if (this.keep(ino) === 0) return this.abort(-Errno.NFILE)
    let result = MORE
    while (result === MORE) {
      this.nextStep()
      // Otherwise somebody has written to it, or made it yet another program, and that counts.
      const isOurs = this.isOfImage(ino) && this.hasSource(ino, source)
      result = isOurs ? this.dropContents(ino) : -Errno.AGAIN
    }
    if (result === 0) this.setFloat(this.inode(ino) + I.SIZE, size)
    return this.endKeeping()
  }
  /** Take a name away, when it is a program of the system image and `isKnown` does not know its contents any more. One that has them here stays, because nothing says which they are. */
  dropImageFile(path: string, isKnown: (source: Int32Array) => boolean): number {
    this.actForSystem()
    this.begin()
    const ino = this.find(ROOT_INO, path, false)
    const isOld = ino >= 0 && this.isOfImage(ino) && this.isElsewhere(ino) && !isKnown(this.sourceAt(ino)!)
    this.abort(0)
    return isOld ? this.unlink(ROOT_INO, path) : Math.min(0, ino)
  }
  /** Whether the page has made the file with this name for a program of its own, and nobody has written to it since. It does not follow a link. */
  isImageFile(path: string): boolean {
    this.actForSystem()
    this.begin()
    const ino = this.find(ROOT_INO, path, false)
    const isOne = ino >= 0 && this.isOfImage(ino)
    this.abort(0)
    return isOne
  }
  /** The directory that `namesIn` has open. */
  private listed = 0
  /**
   * All names in a directory, or -errno. For `patient`, which makes the same call again when the lock was taken or the disk
   * has to bring something. So the directory stays open until it is closed, and is not opened again.
   */
  namesIn(path: string): string[] | number {
    this.actForSystem()
    const handle = this.listed || this.open(ROOT_INO, path, OpenFlag.DIRECTORY, 0)
    if (handle < 0) return handle
    this.listed = handle
    const names: string[] = []
    const errno = this.readdir(handle, 0, (name) => names.push(name) > 0)
    if (errno === BLOCK) return BLOCK
    this.close(handle)
    this.listed = 0
    return errno < 0 ? errno : names
  }
  /** Inside a change. Not one that a program has written to since. */
  private isOfImage(ino: number): boolean {
    return ino < COMPUTED && this.typeOf(ino) === FileType.FILE && (this.w[this.inode(ino) + I.MODE]! & ModeFlag.OF_IMAGE) !== 0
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
    return this.withRoom(0, this.makeStep, path, type, mode, more)
  }
  private makeStep(path: string, type: number, mode: number, more: More): number {
    this.actForSystem()
    this.begin()
    return this.newFile(path, type, mode, more)
  }
  /** Inside a change, which it ends. */
  private newFile(path: string, type: number, mode: number, { device = 0, source, size = 0 }: More): number {
    const parent = this.placeFor(ROOT_INO, path)
    if (parent < 0) return this.abort(parent)
    // As with `makeDirs`, it belongs to whoever has the directory.
    this.actForOwner(parent)
    const ino = this.add(parent, type, mode)
    if (ino < 0) return this.abort(ino)
    const r = this.inode(ino)
    this.setFloat(r + I.SIZE, size)
    if (device !== 0) this.set(r + I.AUX, device)
    if (source && !this.putSource(ino, source)) return this.abort(-Errno.NOSPC)
    return this.end()
  }
  private actForOwner(ino: number): void {
    const r = this.inode(ino)
    this.actFor(this.w[r + I.UID]!, this.w[r + I.GID]!)
  }
  /**
   * Give a file the contents that `source` stands for. Only with the last step they count, so nobody sees a part of them.
   * `BLOCK` when the disk has to make room. The same call then goes on where it was.
   */
  fillContents(ino: number, source: Int32Array, bytes: Uint8Array): number {
    const { who, asking } = this
    const file = this.identityOf(ino)
    if (asking.file[who] !== file) asking.filled[who] = 0
    asking.file[who] = file
    const step = stepPages(this.at) * PAGE
    for (;;) {
      const from = asking.filled[who]!
      const isLast = from + step >= bytes.length
      const fill = (): number => this.fillStep(ino, source, bytes.subarray(from, from + step), from, isLast ? bytes.length : -1)
      const errno = this.withRoom(ino, fill, undefined)
      if (errno === BLOCK) return BLOCK
      asking.filled[who] = isLast || errno !== 0 ? 0 : from + step
      if (errno !== 0 || isLast) return errno
    }
  }
  /** `total` is how many bytes there were when these are the last ones. */
  private fillStep(ino: number, source: Int32Array, from: Uint8Array, at: number, total: number): number {
    this.begin()
    const r = this.inode(ino)
    // It was removed or emptied meanwhile, or has them already. Whoever waits looks again.
    if (!this.hasSource(ino, source)) return this.abort(0)
    const size = this.f[(r + I.SIZE) >> 1]!
    if (at + from.length > size || (total >= 0 && total !== size)) return this.abort(-Errno.IO)
    if (this.lacksRoom(ino)) return this.abort(-Errno.NOSPC)
    this.plan(Math.ceil(from.length / PAGE))
    this.openInode(r)
    const errno = this.copyIn(ino, from, at, size)
    if (errno !== 0) return this.abort(errno)
    this.freeReplaced()
    if (total >= 0) this.dropSource(ino)
    this.dirtyInode(ino)
    return this.end()
  }
  /**
   * Keep a pending file in memory while its contents are on the way, or `fillContents` would no longer find it. A handle, or 0
   * when the row has something else by now or the file has its contents.
   */
  hold(ino: number, source: Int32Array): number {
    this.begin()
    if (!this.hasSource(ino, source)) return this.abort(0)
    const handle = this.newHandle(ino, OpenFlag.PATH, this.owner)
    if (handle === 0) return this.abort(-Errno.NFILE)
    this.end()
    return handle
  }
  /** From now on a name that is missing in this directory may still come from the page. */
  awaitNames(path: string): number {
    return this.withRoom(0, this.awaitNamesStep, path)
  }
  private awaitNamesStep(path: string): number {
    this.actForSystem()
    this.begin()
    const ino = this.find(ROOT_INO, path, true)
    if (ino < 0) return this.abort(ino)
    if (ino >= COMPUTED || this.typeOf(ino) !== FileType.DIR) return this.abort(-Errno.NOTDIR)
    const r = this.inode(ino)
    this.openNames()
    this.set(r + I.MODE, this.w[r + I.MODE]! | ModeFlag.NAMES_COME)
    this.dirtyInode(ino)
    return this.end()
  }
  /** 0, or why it could not be made. A new directory belongs to the owner of the one that it is in, for whom the caller acts from then on. */
  makeDirs(path: string, isNeeded = false): number {
    this.actForSystem()
    for (let end = path.indexOf("/", 1); end >= 0; end = path.indexOf("/", end + 1)) {
      const errno = this.makeDir(path.slice(0, end), isNeeded)
      if (errno < 0) return errno
    }
    return this.makeDir(path, isNeeded)
  }
  private makeDir(path: string, isNeeded: boolean): number {
    const { found } = this
    const made = this.mkdir(ROOT_INO, path, 0o755)
    if (made < 0 && made !== -Errno.EXIST) return made
    const errno = this.stat(ROOT_INO, path, true, found)
    if (isNeeded && errno === -Errno.NOENT && made === -Errno.EXIST) return this.makeTarget(path)
    if (errno === 0) this.actFor(found.uid, found.gid)
    return errno
  }
  /** What a link names is gone, such as a directory in a `/tmp` that was emptied. A volume that needs it could not start any more. */
  private makeTarget(link: string): number {
    const target = this.readlink(ROOT_INO, link)
    if (typeof target === "number") return target
    return this.makeDirs(target.startsWith("/") ? target : `${link.slice(0, link.lastIndexOf("/"))}/${target}`, true)
  }
  /** A directory in which programs can write. A link stays, and what it names is made. */
  giveDir(path: string): number {
    const errno = this.makeDirs(path, true)
    if (errno < 0 || this.uid === USER) return errno
    this.actForSystem()
    return this.chown(ROOT_INO, path, USER, USER)
  }
  /** Nothing is written when it has that mode. */
  giveMode(path: string, mode: number): number {
    const { found } = this
    const errno = this.stat(ROOT_INO, path, true, found)
    if (errno < 0 || found.mode === mode) return errno
    this.actForSystem()
    return this.chmod(ROOT_INO, path, mode)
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
  /** The first `length` bytes of a file, all of them when it has that many. */
  async get(path: string, length: number): Promise<Uint8Array> {
    const handle = await this.patient(() => this.open(ROOT_INO, path, OpenFlag.READ, 0))
    if (handle < 0) throw new Error(`${path}: ${handle}`)
    const bytes = new Uint8Array(length)
    let at = 0
    for (let n = 1; n > 0 && at < length; at += Math.max(0, n)) n = await this.patient(() => this.read(handle, bytes.subarray(at), at))
    await this.patient(() => this.close(handle))
    return bytes.subarray(0, at)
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

  /** The absolute name of a directory. */
  pathOf(ino: number): string | number {
    if (ino >= COMPUTED) return this.computed!.pathOf(ino)
    const result = this.consistent(Head.NAMES, this.pathText, ino)
    return result < 0 ? result : this.said
  }
  private pathText(ino: number): number {
    let path = ""
    for (let at = ino; at !== ROOT_INO; ) {
      const parent = this.w[this.inode(at) + I.PARENT]!
      const d = this.entryOf(parent, at) || this.mountedOver(at)
      if (d === 0) return -Errno.NOENT
      path = `/${this.nameOf(d)}${path}`
      at = parent
    }
    this.said = path || "/"
    return 0
  }
  /** The name of a directory that something is mounted on. Whoever worked in it before still does. */
  private mountedOver(directory: number): number {
    const row = volumesOf(this.w).map(mountRow).find((each) => this.w[each + MountField.COVERED] === directory)
    return row === undefined ? 0 : this.w[row + MountField.NAME]!
  }
  /** One name of a file or directory, for people. It looks through all names, so it is for `/proc` only. */
  pathNow(ino: number): string | number {
    if (ino >= COMPUTED || this.typeOf(ino) === FileType.DIR) return this.pathOf(ino)
    const errno = this.consistent(Head.NAMES, this.anyName, ino)
    return errno < 0 ? errno : this.said
  }
  /** The same for an open file, by the name that it was opened by, or `-ENOENT` when that is gone. */
  pathOfOpen(ino: number, handle: number): string | number {
    if (ino >= COMPUTED || this.typeOf(ino) === FileType.DIR) return this.pathOf(ino)
    const errno = this.consistent(Head.NAMES, this.openedName, ino, handle)
    return errno < 0 ? errno : this.said
  }
  /** Any name will do for a file that was opened here, because only the core in Rust notes by which one it opens. */
  private openedName(ino: number, handle: number): number {
    const entry = this.w[this.at.handle + handle * H.WORDS + H.DIR_AT]!
    if ((entry & NAME_REMOVED) !== 0) return -Errno.NOENT
    return this.isNameOf(entry, ino) ? this.nameText(entry) : this.anyName(ino)
  }
  private anyName(ino: number): number {
    const high = this.w[Head.DENTRY_HIGH]!
    for (let d = 1; d < high; d++) if (this.isNameOf(d, ino)) return this.nameText(d)
    return -Errno.NOENT
  }
  private isNameOf(entry: number, ino: number): boolean {
    const { w, at } = this
    if (entry <= 0 || entry >= at.dentries) return false
    const r = at.dentry + entry * D.WORDS
    return w[r + D.PARENT] !== 0 && w[r + D.CHILD] === ino && (w[r + D.LENGTH]! & DentryFlag.GONE) === 0
  }
  private nameText(entry: number): number {
    const errno = this.pathText(this.w[this.at.dentry + entry * D.WORDS + D.PARENT]!)
    if (errno < 0) return errno
    this.said = `${this.said === "/" ? "" : this.said}/${this.nameOf(entry)}`
    return 0
  }
  private entryOf(parent: number, child: number): number {
    const { w, at } = this
    let steps = 0
    for (let d = w[this.inode(parent) + I.FIRST]!; d > 0 && steps < at.dentries; steps++) {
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
