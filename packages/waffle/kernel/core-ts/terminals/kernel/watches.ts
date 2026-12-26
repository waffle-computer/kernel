/**
 * Watching files. Whoever changes a file notes it for those who watch, inside the change and with the lock held. So an
 * event is there exactly when the change is, in the same order, whoever is ended in between. A reader that is too slow
 * loses events, and is then told so, after all that came before.
 */
import { type Change, Change as C, type Witness } from "../../files/src/shared/witness.ts"
import { COMPUTED, DentryField as D, DentryFlag, HandleField as H, Head, INLINE_NAME_WORDS, InodeField as N, type Layout, NAME_LENGTH, NAME_REMOVED, OVERFLOW_WORDS, OverflowField as O, isStaying, stayBit, stayWord } from "../../files/src/shared/layout.ts"
import { FileType as StoreType, ROOT_INO } from "../../files/src/store.ts"
import { type FileType, type Kernel, MODULE_TAG, Ready } from "../../combined/kernel/kernel.ts"
import { Access, BLOCK_BYTES, Errno, F, FD_CLOEXEC, FILE_ACCESS, MAX_TERMINALS, NONE } from "../../combined/kernel/layout.ts"
import { newFileFor } from "./epoll.ts"
import { claim } from "./events.ts"
import { Kind, NONBLOCK } from "./kinds.ts"
import { FileWatch as W, Inotify as V, INOTIFY_BASE, MAX_INOTIFY, MAX_WATCH_BLOCKS, WATCH_LIST_BASE, WATCH_LISTS, Watching as G, WATCHING_BASE } from "./rows.ts"

/** Bits of a mask beside those of `Change`, as Linux has them. */
export enum Bit {
  OVERFLOW = 0x4000,
  IGNORED = 0x8000,
  ONLYDIR = 0x0100_0000,
  DONT_FOLLOW = 0x0200_0000,
  EXCL_UNLINK = 0x0400_0000,
  /** Not on Linux: the watch is for all that is below the directory too, and names are paths from there. */
  RECURSIVE = 0x0800_0000,
  MASK_CREATE = 0x1000_0000,
  MASK_ADD = 0x2000_0000,
  ISDIR = 0x4000_0000,
  /** Bit 31, as a signed word. */
  ONESHOT = 1 << 31,
}
export const ALL_CHANGES = 0xfff
/** What `Head.WATCHED` can say. */
const HEARD = ALL_CHANGES | Bit.RECURSIVE
/** What stays in the mask of a watch. */
const KEPT = HEARD | Bit.ONESHOT
/** Of these, those who watch the file itself are told as well as those who watch its directory. */
const TOLD_TO_ITSELF = C.READ | C.WRITTEN | C.ATTRIBUTES | C.CLOSED_WRITER | C.CLOSED_READER | C.OPENED | C.MOVED

export enum InotifyState {
  FREE = 0,
  DESCRIPTOR = 1,
  PAGE = 2,
}
/** `struct inotify_event`, in words. The name follows. */
export enum Event {
  Number = 0,
  Mask = 1,
  Pair = 2,
  NameBytes = 3,
  WORDS = 4,
}
export const EVENT_BYTES = Event.WORDS * 4
/** Names are filled up with zeros to a multiple of this, with one at least. */
export const NAME_UNIT = 16
/** An unread block says first which one follows and where its records end. */
export enum BlockHead {
  NEXT = 0,
  END = 1,
  WORDS = 2,
}
export const BLOCK_HEAD_BYTES = BlockHead.WORDS * 4
/** About 16,000 events with short names, as many as Linux keeps. */
export const MOST_BLOCKS = 8
export const LONGEST_PATH = 4096
const NOBODY = -1
const ROWS_PER_BLOCK = BLOCK_BYTES / 4 / W.WORDS
export const MAX_FILE_WATCHES = MAX_WATCH_BLOCKS * ROWS_PER_BLOCK
export const EVENTS_TAG = MODULE_TAG + MAX_TERMINALS
export const ROWS_TAG = EVENTS_TAG + MAX_INOTIFY
/** Directories whose name a Worker remembers. */
const NAMES_KEPT = 1024

const rowOf = (inotify: number): number => INOTIFY_BASE + inotify * V.WORDS
const listOf = (ino: number): number => WATCH_LIST_BASE + (ino & (WATCH_LISTS - 1))

/** What this needs of the file store. */
export interface WatchedStore {
  readonly w: Int32Array
  readonly bytes: Uint8Array
  readonly at: Layout
}

export class FileWatches implements FileType, Witness {
  /** The path that is being told, at its end, because the names of directories go before it. */
  private readonly path = new Uint8Array(LONGEST_PATH)
  private pathFrom = LONGEST_PATH
  /** Hints: under which name a directory was found the last time. */
  private readonly named = new Int32Array(NAMES_KEPT)

  constructor(readonly kernel: Kernel, private readonly store: WatchedStore) {
    kernel.types[Kind.INOTIFY] = this
  }

  // Those who watch

  private wordOf(block: number): number {
    return this.kernel.blockAt(block) >> 2
  }
  create(slot: number, nonblock: boolean, cloexec: boolean): number {
    const { kernel } = this
    return kernel.update(() => {
      const inotify = this.open(InotifyState.DESCRIPTOR)
      if (inotify < 0) return inotify
      return newFileFor(kernel, slot, Kind.INOTIFY, inotify, (Access.Read << FILE_ACCESS) | (nonblock ? NONBLOCK : 0), cloexec ? FD_CLOEXEC : 0)
    })
  }
  /** The lock is held, here and in all that follows. */
  open(state: InotifyState): number {
    const inotify = claim(this.kernel, INOTIFY_BASE, V.WORDS, MAX_INOTIFY)
    if (inotify < 0) return -Errno.MFILE
    this.kernel.set(rowOf(inotify) + V.State, state)
    return inotify
  }
  closed(file: number): void {
    this.end(this.kernel.fileWord(file, F.Target))
  }
  end(inotify: number): void {
    const { kernel } = this
    const { words } = kernel
    const row = rowOf(inotify)
    const hadWatches = words[row + V.Watches] !== 0
    this.dropAll(row)
    for (let block = words[row + V.First]!; block !== 0; ) {
      const next = block === words[row + V.Last] ? 0 : words[this.wordOf(block - 1) + BlockHead.NEXT]!
      kernel.free(block - 1, 1)
      block = next
    }
    kernel.set(row + V.State, InotifyState.FREE)
    if (hadWatches && this.wanted !== 0) this.sumUp()
  }

  // Watches

  /** Watch `ino`. Answers the number of the watch. */
  add(inotify: number, ino: number, mask: number): number {
    const { kernel } = this
    const { words } = kernel
    const known = this.find(inotify, ino)
    if (known !== 0) {
      if (mask & Bit.MASK_CREATE) return -Errno.EXIST
      const at = this.watchAt(known) + W.Mask
      kernel.set(at, (mask & Bit.MASK_ADD ? words[at]! : 0) | (mask & KEPT))
      this.hearOf(this.wanted | (mask & HEARD))
      return words[this.watchAt(known) + W.Number]!
    }
    const watch = this.freeWatch()
    if (watch === 0) return -Errno.NOSPC
    const at = this.watchAt(watch)
    const row = rowOf(inotify)
    const number = words[row + V.Number]! + 1
    kernel.set(at + W.Owner, inotify + 1)
    kernel.set(at + W.Number, number)
    kernel.set(at + W.Inode, ino)
    kernel.set(at + W.Mask, mask & KEPT)
    kernel.set(at + W.NextHere, words[listOf(ino)]!)
    kernel.set(at + W.Next, words[row + V.Watches]!)
    kernel.set(listOf(ino), watch)
    this.keepRow(ino, true)
    kernel.set(row + V.Watches, watch)
    kernel.set(row + V.Number, number)
    kernel.set(WATCHING_BASE + G.Count, words[WATCHING_BASE + G.Count]! + 1)
    this.hearOf(this.wanted | (mask & HEARD) | C.GONE)
    return number
  }
  remove(inotify: number, number: number): number {
    const { words } = this.kernel
    let watch = words[rowOf(inotify) + V.Watches]!
    while (watch !== 0 && words[this.watchAt(watch) + W.Number] !== number) watch = words[this.watchAt(watch) + W.Next]!
    if (watch === 0) return -Errno.INVAL
    this.drop(watch)
    return 0
  }

  private get wanted(): number {
    return this.store.w[Head.WATCHED]!
  }
  private hearOf(changes: number): void {
    if (this.wanted !== changes) this.kernel.set(this.kernel.at.base + Head.WATCHED, changes)
  }
  /** What those who are left want to hear. Until then a kind of change may be noted that nobody wants, which only costs time. */
  private sumUp(): void {
    const { words } = this.kernel
    let changes = 0
    const high = words[WATCHING_BASE + G.High]!
    for (let watch = 1; watch <= high; watch++) {
      const at = this.watchAt(watch)
      if (words[at + W.Owner] !== 0) changes |= words[at + W.Mask]! | C.GONE
    }
    this.hearOf(changes & HEARD)
  }
  private watchAt(watch: number): number {
    const block = Math.floor((watch - 1) / ROWS_PER_BLOCK)
    return this.wordOf(this.kernel.words[WATCHING_BASE + G.Blocks + block]! - 1) + ((watch - 1) % ROWS_PER_BLOCK) * W.WORDS
  }
  /** The first watch on `ino` from `watch` on, in its list. */
  private follow(watch: number, ino: number): number {
    const { words } = this.kernel
    while (watch !== 0 && words[this.watchAt(watch) + W.Inode] !== ino) watch = words[this.watchAt(watch) + W.NextHere]!
    return watch
  }
  private find(inotify: number, ino: number): number {
    const { words } = this.kernel
    let watch = this.follow(words[listOf(ino)]!, ino)
    while (watch !== 0 && words[this.watchAt(watch) + W.Owner] !== inotify + 1) watch = this.follow(words[this.watchAt(watch) + W.NextHere]!, ino)
    return watch
  }
  /** An unused row, or 0. */
  private freeWatch(): number {
    const { kernel } = this
    const { words } = kernel
    const free = words[WATCHING_BASE + G.Free]!
    if (free !== 0) {
      kernel.set(WATCHING_BASE + G.Free, words[this.watchAt(free) + W.Next]!)
      return free
    }
    const high = words[WATCHING_BASE + G.High]!
    if (high === MAX_FILE_WATCHES) return 0
    if (high % ROWS_PER_BLOCK === 0) {
      const block = kernel.allocate(1, ROWS_TAG)
      if (block === NONE) return 0
      kernel.set(WATCHING_BASE + G.Blocks + high / ROWS_PER_BLOCK, block + 1)
    }
    kernel.set(WATCHING_BASE + G.High, high + 1)
    return high + 1
  }
  /** Takes it out of the list of its file, and says so to its owner. */
  private drop(watch: number): void {
    const { words } = this.kernel
    const at = this.watchAt(watch)
    let link = rowOf(words[at + W.Owner]! - 1) + V.Watches
    this.note(at, Bit.IGNORED, 0, false)
    while (words[link] !== watch) link = this.watchAt(words[link]!) + W.Next
    this.kernel.set(link, words[at + W.Next]!)
    this.unlist(watch)
    this.freeRow(watch)
  }
  private unlist(watch: number): void {
    const { words } = this.kernel
    const at = this.watchAt(watch)
    let link = listOf(words[at + W.Inode]!)
    while (words[link] !== watch) link = this.watchAt(words[link]!) + W.NextHere
    this.kernel.set(link, words[at + W.NextHere]!)
    const ino = words[at + W.Inode]!
    if (this.follow(words[listOf(ino)]!, ino) === 0) this.keepRow(ino, false)
  }
  /** Whether the file keeps its row in memory. Watches name it by that, and nobody needs to have it open. One of `/proc` has no row. */
  private keepRow(ino: number, isKept: boolean): void {
    if (ino >= COMPUTED) return
    const { kernel, store: { at } } = this
    const word = at.base + stayWord(at, ino)
    const bits = kernel.words[word]!
    kernel.set(word, isKept ? bits | stayBit(ino) : bits & ~stayBit(ino))
  }
  private freeRow(watch: number): void {
    const { kernel } = this
    const { words } = kernel
    const at = this.watchAt(watch)
    kernel.set(at + W.Owner, 0)
    kernel.set(at + W.Next, words[WATCHING_BASE + G.Free]!)
    kernel.set(WATCHING_BASE + G.Free, watch)
    const left = words[WATCHING_BASE + G.Count]! - 1
    kernel.set(WATCHING_BASE + G.Count, left)
    if (left > 0) return
    // Nobody watches any more, so none of this has to stay.
    this.hearOf(0)
    for (let part = 0; part * ROWS_PER_BLOCK < words[WATCHING_BASE + G.High]!; part++) kernel.free(words[WATCHING_BASE + G.Blocks + part]! - 1, 1)
    const names = words[WATCHING_BASE + G.Names]!
    if (names !== 0) {
      kernel.free(names - 1, 1)
      kernel.set(WATCHING_BASE + G.Names, 0)
    }
    kernel.set(WATCHING_BASE + G.Free, 0)
    kernel.set(WATCHING_BASE + G.High, 0)
  }
  /** All watches of one owner that ends. There may be more than fit in one change. */
  private dropAll(row: number): void {
    const { kernel } = this
    for (let watch = kernel.words[row + V.Watches]!; watch !== 0; watch = kernel.words[row + V.Watches]!) {
      const next = kernel.words[this.watchAt(watch) + W.Next]!
      // Rust takes them all from their files first, and its Worker can be lost before it has freed their rows.
      if (kernel.words[this.watchAt(watch) + W.Inode] !== 0) this.unlist(watch)
      kernel.set(row + V.Watches, next)
      this.freeRow(watch)
      kernel.savepoint()
    }
  }

  // Changes

  spread(): void {
    const { wakes } = this.kernel
    if (wakes.length > 0) (this.kernel as unknown as { flush(): void }).flush()
  }
  tellOpen(change: Change, ino: number, handle: number): void {
    const { at, w } = this.store
    if (w[at.inode + ino * N.WORDS + N.MODE]! >>> 16 === StoreType.DIR) return this.tell(change, ino, 0)
    const hint = at.handle + handle * H.WORDS + H.DIR_AT
    // Rust notes this bit, and whoever asks for the name of the open file needs it.
    const removed = w[hint]! & NAME_REMOVED
    let entry = w[hint]! ^ removed
    if (!this.isNameOf(entry, ino)) {
      entry = this.anyName(ino)
      this.kernel.set(at.base + hint, entry | removed)
    }
    this.tell(change, ino, entry)
  }
  tell(change: Change, ino: number, entry: number, pair = 0): void {
    const { at, w } = this.store
    const isDirectory = w[at.inode + ino * N.WORDS + N.MODE]! >>> 16 === StoreType.DIR
    const what = isDirectory && change !== C.MOVED ? change | Bit.ISDIR : change
    if (entry >= 0) this.tellAbove(change, what, entry || this.nameOf(ino, isDirectory), pair)
    if (change & TOLD_TO_ITSELF) this.tellHere(ino, change, what, pair, false)
  }
  tellGone(ino: number): void {
    const { words } = this.kernel
    let watch = this.follow(words[listOf(ino)]!, ino)
    if (watch === 0) return
    while (watch !== 0) {
      const at = this.watchAt(watch)
      const next = this.follow(words[at + W.NextHere]!, ino)
      if (words[at + W.Mask]! & C.GONE) this.note(at, C.GONE, 0, false)
      this.drop(watch)
      watch = next
    }
  }

  /** Tells all who watch `ino` with all of `bits`. */
  private tellHere(ino: number, change: Change, what: number, pair: number, isNamed: boolean, bits = 0): void {
    const { words } = this.kernel
    for (let watch = this.follow(words[listOf(ino)]!, ino); watch !== 0; ) {
      const told = watch
      const at = this.watchAt(told)
      const mask = words[at + W.Mask]!
      watch = this.follow(words[at + W.NextHere]!, ino)
      if (!(mask & change) || (mask & bits) !== bits) continue
      this.note(at, what, pair, isNamed)
      if (mask & Bit.ONESHOT) this.drop(told)
    }
  }
  /** Tells those who watch the directory in which this name is, and those who watch a whole tree with it. */
  private tellAbove(change: Change, what: number, entry: number, pair: number): void {
    if (entry === 0) return
    const { at, w } = this.store
    const parent = w[at.dentry + entry * D.WORDS + D.PARENT]!
    const top = this.wanted & Bit.RECURSIVE ? this.highest(parent, change) : 0
    if (top === 0 && !this.isHeard(parent, change)) return
    this.pathFrom = LONGEST_PATH
    this.putName(entry)
    this.tellHere(parent, change, what, pair, true)
    for (let directory = parent; top !== 0 && directory !== top; ) {
      const above = w[at.inode + directory * N.WORDS + N.PARENT]!
      this.putName(this.nameOf(directory, true))
      directory = above
      this.tellHere(directory, change, what, pair, true, Bit.RECURSIVE)
    }
  }
  /** The highest directory from `directory` on that somebody watches together with all below it, or 0. */
  private highest(directory: number, change: Change): number {
    const { at, w } = this.store
    let top = 0
    for (let here = directory; ; here = w[at.inode + here * N.WORDS + N.PARENT]!) {
      if (this.isHeard(here, change, Bit.RECURSIVE)) top = here
      if (here === ROOT_INO) return top
    }
  }
  /** Whether a watch on `ino` with all of `bits` is for such a change. */
  private isHeard(ino: number, change: Change, bits = 0): boolean {
    const { words } = this.kernel
    for (let watch = this.follow(words[listOf(ino)]!, ino); watch !== 0; watch = this.follow(words[this.watchAt(watch) + W.NextHere]!, ino)) {
      const mask = words[this.watchAt(watch) + W.Mask]!
      if ((mask & bits) === bits && mask & change) return true
    }
    return false
  }

  // Names

  private isNameOf(entry: number, ino: number): boolean {
    const { at, w } = this.store
    if (entry <= 0 || entry >= at.dentries) return false
    const r = at.dentry + entry * D.WORDS
    return w[r + D.CHILD] === ino && w[r + D.PARENT] !== 0 && (w[r + D.LENGTH]! & DentryFlag.GONE) === 0
  }
  private nameOf(ino: number, isDirectory: boolean): number {
    if (!isDirectory) return this.anyName(ino)
    if (ino === ROOT_INO) return 0
    const { at, w } = this.store
    const hint = ino % NAMES_KEPT
    if (this.isNameOf(this.named[hint]!, ino)) return this.named[hint]!
    let entry = w[at.inode + w[at.inode + ino * N.WORDS + N.PARENT]! * N.WORDS + N.FIRST]!
    while (entry !== 0 && w[at.dentry + entry * D.WORDS + D.CHILD] !== ino) entry = w[at.dentry + entry * D.WORDS + D.NEXT]!
    this.named[hint] = entry
    return entry
  }
  /** Goes through all names. Only for a file that was opened before anybody watched, that got another name since, or that a link led to. */
  private anyName(ino: number): number {
    const { at, w } = this.store
    if (w[at.inode + ino * N.WORDS + N.NLINK] === 0) return 0
    const high = w[Head.DENTRY_HIGH]!
    for (let entry = 1; entry < high; entry++) if (w[at.dentry + entry * D.WORDS + D.CHILD] === ino && this.isNameOf(entry, ino)) return entry
    return 0
  }
  /** Puts a name before the path. One that gets too long leaves no room for the note, so the reader is told that something was lost. */
  private putName(entry: number): void {
    const { at, bytes, w } = this.store
    const r = at.dentry + entry * D.WORDS
    const length = w[r + D.LENGTH]! & NAME_LENGTH
    const isFirst = this.pathFrom === LONGEST_PATH
    const from = this.pathFrom - length - (isFirst ? 0 : 1)
    if (entry === 0 || from < 0) {
      this.pathFrom = NOBODY
      return
    }
    if (!isFirst) this.path[from + length] = 47
    this.pathFrom = from
    if (length <= INLINE_NAME_WORDS * 4) {
      this.path.set(bytes.subarray((r + D.NAME) * 4, (r + D.NAME) * 4 + length), from)
      return
    }
    let slot = w[r + D.NAME]!
    for (let done = 0; done < length; done += OVERFLOW_WORDS * 4) {
      const part = (at.dentry + slot * D.WORDS + O.NAME) * 4
      this.path.set(bytes.subarray(part, part + Math.min(OVERFLOW_WORDS * 4, length - done)), from + done)
      slot = w[at.dentry + slot * D.WORDS + O.NEXT]!
    }
  }

  // Records

  /** Leaves a record for the owner of the watch in row `at`. */
  private note(at: number, what: number, pair: number, isNamed: boolean): void {
    const { kernel } = this
    const { words } = kernel
    const row = rowOf(words[at + W.Owner]! - 1)
    if (words[row + V.Lost] !== 0) return
    if (isNamed && this.pathFrom === NOBODY) return this.lose(row)
    const length = isNamed ? LONGEST_PATH - this.pathFrom : 0
    const nameBytes = length === 0 ? 0 : (Math.floor(length / NAME_UNIT) + 1) * NAME_UNIT
    if (this.isNewest(row, words[at + W.Number]!, what, nameBytes, length)) return
    const wasEmpty = words[row + V.First] === 0
    if (!this.makeRoom(row, EVENT_BYTES + nameBytes)) return this.lose(row)
    // Nobody reads this before `WriteAt` says so.
    const from = words[row + V.WriteAt]!
    const to = this.wordOf(words[row + V.Last]! - 1) + (from >> 2)
    words[to + Event.Number] = words[at + W.Number]!
    words[to + Event.Mask] = what
    words[to + Event.Pair] = pair
    words[to + Event.NameBytes] = nameBytes
    if (length > 0) {
      const name = (to + Event.WORDS) * 4
      words.fill(0, to + Event.WORDS + (nameBytes >> 2) - NAME_UNIT / 4, to + Event.WORDS + (nameBytes >> 2))
      kernel.bytes.set(this.path.subarray(this.pathFrom), name)
    }
    kernel.set(row + V.Newest, from)
    kernel.set(row + V.WriteAt, from + EVENT_BYTES + nameBytes)
    this.wake(row, wasEmpty)
  }
  /** The same thing twice in a row is told once. */
  private isNewest(row: number, number: number, what: number, nameBytes: number, length: number): boolean {
    const { bytes, words } = this.kernel
    const newest = words[row + V.Newest]!
    if (newest === 0 || what & Bit.IGNORED) return false
    const at = this.wordOf(words[row + V.Last]! - 1) + (newest >> 2)
    if (words[at + Event.Number] !== number || words[at + Event.Mask] !== what || words[at + Event.NameBytes] !== nameBytes) return false
    const name = (at + Event.WORDS) * 4
    for (let i = 0; i < length; i++) if (bytes[name + i] !== this.path[this.pathFrom + i]) return false
    return length === 0 || bytes[name + length] === 0
  }
  private makeRoom(row: number, size: number): boolean {
    const { kernel } = this
    const { words } = kernel
    const last = words[row + V.Last]!
    if (last !== 0 && words[row + V.WriteAt]! + size <= BLOCK_BYTES) return true
    const count = words[row + V.Blocks]!
    const block = count === MOST_BLOCKS || !kernel.hasSpareBlock() ? NONE : kernel.allocate(1, EVENTS_TAG + (row - INOTIFY_BASE) / V.WORDS)
    if (block === NONE) return false
    if (last === 0) {
      kernel.set(row + V.First, block + 1)
      kernel.set(row + V.ReadAt, BLOCK_HEAD_BYTES)
    } else {
      // Nobody looks at these two while it is the last one.
      words[this.wordOf(last - 1) + BlockHead.NEXT] = block + 1
      words[this.wordOf(last - 1) + BlockHead.END] = words[row + V.WriteAt]!
    }
    kernel.set(row + V.Last, block + 1)
    kernel.set(row + V.WriteAt, BLOCK_HEAD_BYTES)
    kernel.set(row + V.Blocks, count + 1)
    return true
  }
  private lose(row: number): void {
    const wasEmpty = this.kernel.words[row + V.First] === 0
    this.kernel.set(row + V.Lost, 1)
    this.wake(row, wasEmpty)
  }
  private wake(row: number, wasEmpty: boolean): void {
    if (this.kernel.words[row + V.State] !== InotifyState.PAGE) return this.kernel.wakeWaiters(row + V.Wait)
    if (wasEmpty) this.kernel.wakes.push(row + V.PageWake)
  }

  // Reading

  read(slot: number, file: number, nonblock: boolean, into: Uint8Array): number {
    const { kernel } = this
    return kernel.update(() => {
      const row = rowOf(kernel.fileWord(file, F.Target))
      if (this.isEmpty(row)) return nonblock ? -Errno.AGAIN : kernel.waitOn(slot, row + V.Wait)
      return this.take(row, into)
    })
  }
  private isEmpty(row: number): boolean {
    return this.kernel.words[row + V.First] === 0 && this.kernel.words[row + V.Lost] === 0
  }
  /** Whole records, as many as fit. The bytes, or `EINVAL` when not even one does. */
  takeFor(inotify: number, into: Uint8Array): number {
    return this.isEmpty(rowOf(inotify)) ? 0 : this.take(rowOf(inotify), into)
  }
  private take(row: number, into: Uint8Array): number {
    const { kernel } = this
    const { words } = kernel
    let done = 0
    while (words[row + V.First] !== 0) {
      const block = words[row + V.First]! - 1
      const isLast = block + 1 === words[row + V.Last]
      const from = words[row + V.ReadAt]!
      const end = isLast ? words[row + V.WriteAt]! : words[this.wordOf(block) + BlockHead.END]!
      const to = this.fitting(block, from, end, into.length - done)
      into.set(kernel.bytes.subarray(kernel.blockAt(block) + from, kernel.blockAt(block) + to), done)
      done += to - from
      if (to < end) {
        if (to > from) kernel.set(row + V.ReadAt, to)
        return done || -Errno.INVAL
      }
      this.leaveBlock(row, block, isLast)
    }
    if (words[row + V.Lost] === 0) return done
    if (into.length - done < EVENT_BYTES) return done || -Errno.INVAL
    const view = new DataView(into.buffer, into.byteOffset + done, EVENT_BYTES)
    for (const [word, value] of [[Event.Number, NOBODY], [Event.Mask, Bit.OVERFLOW], [Event.Pair, 0], [Event.NameBytes, 0]] as const) view.setInt32(word * 4, value, true)
    kernel.set(row + V.Lost, 0)
    return done + EVENT_BYTES
  }
  /** Where the last record ends that is within `room` bytes from `from`. */
  private fitting(block: number, from: number, end: number, room: number): number {
    if (end - from <= room) return end
    let to = from
    for (;;) {
      const next = to + EVENT_BYTES + this.kernel.words[this.wordOf(block) + (to >> 2) + Event.NameBytes]!
      if (next - from > room) return to
      to = next
    }
  }
  private leaveBlock(row: number, block: number, isLast: boolean): void {
    const { kernel } = this
    const next = isLast ? 0 : kernel.words[this.wordOf(block) + BlockHead.NEXT]!
    kernel.free(block, 1)
    kernel.set(row + V.First, next)
    kernel.set(row + V.ReadAt, BLOCK_HEAD_BYTES)
    kernel.set(row + V.Blocks, kernel.words[row + V.Blocks]! - 1)
    if (!isLast) return
    kernel.set(row + V.Last, 0)
    kernel.set(row + V.Newest, 0)
  }
  /** Bytes that wait. */
  unread(file: number): number {
    const { words } = this.kernel
    const row = rowOf(this.kernel.fileWord(file, F.Target))
    let sum = words[row + V.Lost] === 0 ? 0 : EVENT_BYTES
    let from = words[row + V.ReadAt]!
    for (let block = words[row + V.First]!; block !== 0; from = BLOCK_HEAD_BYTES) {
      const isLast = block === words[row + V.Last]
      sum += (isLast ? words[row + V.WriteAt]! : words[this.wordOf(block - 1) + BlockHead.END]!) - from
      block = isLast ? 0 : words[this.wordOf(block - 1) + BlockHead.NEXT]!
    }
    return sum
  }
  readiness(file: number, want: number): number {
    return want & Access.Read && !this.isEmpty(rowOf(this.kernel.fileWord(file, F.Target))) ? Ready.In : 0
  }
  watch(file: number, _want: number, on: (list: number) => void): void {
    on(rowOf(this.kernel.fileWord(file, F.Target)) + V.Wait)
  }

  /** What is wrong with these tables. */
  audit(): string[] {
    const { kernel } = this
    const { words } = kernel
    const wrong: string[] = []
    const owned = Array.from({ length: MAX_INOTIFY }, () => 0)
    let count = 0
    /** In Rust an inotify that closes takes its watches from their files first. Whoever is ended then leaves some on its own list. */
    let leaving = 0
    let changes = 0
    for (let list = 0; list < WATCH_LISTS; list++)
      for (let watch = words[WATCH_LIST_BASE + list]!; watch !== 0; watch = words[this.watchAt(watch) + W.NextHere]!) {
        const at = this.watchAt(watch)
        const ino = words[at + W.Inode]!
        count++
        owned[words[at + W.Owner]! - 1]!++
        changes |= words[at + W.Mask]! | C.GONE
        if (listOf(ino) !== WATCH_LIST_BASE + list) wrong.push(`watch ${watch} is in the list of another file`)
        if (this.store.w[this.store.at.inode + ino * N.WORDS + N.MODE] === 0) wrong.push(`watch ${watch} is on a file that has gone`)
        if (ino < COMPUTED && !isStaying(this.store.w, this.store.at, ino)) wrong.push(`watch ${watch} is on a file whose row may leave`)
      }
    if (count === 0 && words[WATCHING_BASE + G.Names] !== 0) wrong.push("names of files are kept, and nobody watches")
    const missing = changes & HEARD & ~this.wanted
    if (missing !== 0 || (count === 0 && this.wanted !== 0)) wrong.push(`changes ${this.wanted.toString(16)} noted, ${changes.toString(16)} wanted`)
    for (let inotify = 0; inotify < MAX_INOTIFY; inotify++) {
      const row = rowOf(inotify)
      const isFree = words[row + V.State] === InotifyState.FREE
      let own = 0
      for (let watch = isFree ? 0 : words[row + V.Watches]!; watch !== 0; watch = words[this.watchAt(watch) + W.Next]!)
        if (words[this.watchAt(watch) + W.Inode] === 0) leaving++
        else own++
      if (own !== owned[inotify]) wrong.push(`inotify ${inotify} has ${own} watches, ${owned[inotify]} are its`)
    }
    const noted = words[WATCHING_BASE + G.Count]
    if (count + leaving !== noted) wrong.push(`${noted} watches on files noted, ${count} there, ${leaving} leaving`)
    return wrong
  }
}
