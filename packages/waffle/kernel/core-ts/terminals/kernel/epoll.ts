/**
 * `epoll`. A program says once what it watches. Each watch stays on the lists of its file, and whoever changes
 * the file puts it on the list of those with something to tell. So a wait costs as much as there is news, however
 * many files are watched.
 */
import { type FileType, type Kernel, Ready } from "../../combined/kernel/kernel.ts"
import { Access, Errno, F, FD_CLOEXEC, FILE_ACCESS, FILE_BASE, MASK_WORDS, NONE, WANT_END } from "../../combined/kernel/layout.ts"
import { Kind } from "./kinds.ts"
import { Epoll as E, EPOLL_BASE, Link, LINKS, MAX_EPOLLS, MAX_WATCHES, Watch as W, WATCH_BASE } from "./rows.ts"

export enum Ctl {
  ADD = 1,
  DEL = 2,
  MOD = 3,
}
/** Bits of `epoll_event.events` beside those of `poll`. */
export enum EpollBit {
  EXCLUSIVE = 1 << 28,
  /** For computers that sleep. It is taken, and means nothing here. */
  WAKEUP = 1 << 29,
  ONESHOT = 1 << 30,
  /** Bit 31, as a signed word. */
  ET = 1 << 31,
}
const ALWAYS = Ready.Err | Ready.Hup
const DEEPEST = 4

const rowOf = (epoll: number): number => EPOLL_BASE + epoll * E.WORDS
const watchAt = (watch: number): number => WATCH_BASE + (watch - 1) * W.WORDS
const wantOf = (events: number): number => (events & Ready.In ? Access.Read : 0) | (events & Ready.Out ? Access.Write : 0) | (events & Ready.End ? WANT_END : 0)

export class Epolls implements FileType {
  constructor(readonly kernel: Kernel) {
    kernel.types[Kind.EPOLL] = this
    kernel.onWatched = (list) => this.tell(list)
    kernel.onWatchedClosed = (file) => this.fileClosed(file)
    kernel.onMoved = (file) => this.moved(file)
  }

  create(slot: number, cloexec: boolean): number {
    const { kernel } = this
    const { words } = kernel
    return kernel.update(() => {
      for (let epoll = 0; epoll < MAX_EPOLLS; epoll++) {
        const row = rowOf(epoll)
        if (words[row + E.State]) continue
        words.fill(0, row + 1, row + E.WORDS)
        kernel.set(row + E.State, 1)
        return newFileFor(kernel, slot, Kind.EPOLL, epoll, (Access.Read | Access.Write) << FILE_ACCESS, cloexec ? FD_CLOEXEC : 0)
      }
      return -Errno.MFILE
    })
  }
  closed(file: number): void {
    const epoll = this.kernel.fileWord(file, F.Target)
    if (this.kernel.words[rowOf(epoll) + E.Count]! > 0) this.dropAll(W.Epoll, epoll + 1)
    this.kernel.set(rowOf(epoll) + E.State, 0)
  }
  private fileClosed(file: number): void {
    this.dropAll(W.File, file)
  }
  private moved(file: number): void {
    this.each((watch, row) => {
      if (this.kernel.words[row + W.File] !== file) return
      for (let link = 0; link < LINKS; link++) this.unlink(watch, link)
      this.linkAll(watch)
      this.ready(watch)
    })
  }
  /** There may be more than fit in one change. */
  private dropAll(field: W, value: number): void {
    this.each((watch, row) => {
      if (this.kernel.words[row + field] !== value) return
      this.drop(watch)
      this.kernel.savepoint()
    })
  }
  private each(use: (watch: number, row: number) => void): void {
    for (let watch = 1; watch <= MAX_WATCHES; watch++) if (this.kernel.words[watchAt(watch) + W.Epoll]) use(watch, watchAt(watch))
  }

  // Watches

  control(slot: number, epollFd: number, op: number, fd: number, events: number, dataLow: number, dataHigh: number): number {
    const { kernel } = this
    return kernel.update(() => {
      kernel.beginAsking()
      const own = kernel.file(slot, epollFd)
      const file = kernel.file(slot, fd)
      // All of this is in the order of Linux.
      if (own < 0 || file < 0) return -Errno.BADF
      const kind = kernel.fileWord(file, F.Kind)
      if (!canWatch(kind)) return -Errno.PERM
      if (kernel.fileWord(own, F.Kind) !== (Kind.EPOLL as number) || own === file) return -Errno.INVAL
      if (events & EpollBit.EXCLUSIVE && !mayBeExclusive(op, kind, events)) return -Errno.INVAL
      const epoll = kernel.fileWord(own, F.Target)
      const watch = this.find(epoll, file, fd)
      if (op === Ctl.ADD) return watch ? -Errno.EXIST : this.add(epoll, file, fd, events, dataLow, dataHigh, slot)
      if (op !== Ctl.DEL && op !== Ctl.MOD) return -Errno.INVAL
      if (!watch) return -Errno.NOENT
      if (op === Ctl.MOD && kernel.words[watchAt(watch) + W.Events]! & EpollBit.EXCLUSIVE) return -Errno.INVAL
      this.drop(watch)
      return op === Ctl.DEL ? 0 : this.add(epoll, file, fd, events, dataLow, dataHigh, slot)
    })
  }
  private find(epoll: number, file: number, fd: number): number {
    const { words } = this.kernel
    for (let watch = 1; watch <= MAX_WATCHES; watch++) {
      const row = watchAt(watch)
      if (words[row + W.Epoll] === epoll + 1 && words[row + W.File] === file && words[row + W.Fd] === fd) return watch
    }
    return 0
  }
  private add(epoll: number, file: number, fd: number, events: number, dataLow: number, dataHigh: number, slot: number): number {
    const { kernel } = this
    const { words } = kernel
    if (this.isTooDeep(epoll, file)) return -Errno.LOOP
    let watch = 1
    while (watch <= MAX_WATCHES && words[watchAt(watch) + W.Epoll]) watch++
    if (watch > MAX_WATCHES) return -Errno.NOSPC
    const row = watchAt(watch)
    // This notes them all, so what is written into them next is taken back too.
    kernel.clear(row + 1, row + W.WORDS)
    words[row + W.File] = file
    words[row + W.Fd] = fd
    words[row + W.Events] = events | ALWAYS
    words[row + W.DataLow] = dataLow
    words[row + W.DataHigh] = dataHigh
    kernel.set(row + W.Epoll, epoll + 1)
    const watches = FILE_BASE + file * F.WORDS + F.Watches
    kernel.set(watches, words[watches]! + 1)
    kernel.set(rowOf(epoll) + E.Count, words[rowOf(epoll) + E.Count]! + 1)
    this.linkAll(watch)
    if (this.newsOf(row, slot) !== 0) this.ready(watch)
    return 0
  }
  private drop(watch: number): void {
    const { kernel } = this
    const { words } = kernel
    const row = watchAt(watch)
    const epoll = words[row + W.Epoll]! - 1
    if (words[row + W.IsReady]) this.unready(watch)
    for (let link = 0; link < LINKS; link++) this.unlink(watch, link)
    const watches = FILE_BASE + words[row + W.File]! * F.WORDS + F.Watches
    kernel.set(watches, words[watches]! - 1)
    kernel.set(rowOf(epoll) + E.Count, words[rowOf(epoll) + E.Count]! - 1)
    kernel.set(row + W.Epoll, 0)
  }
  /** Puts a watch on the lists of its file. */
  private linkAll(watch: number): void {
    const { kernel } = this
    const row = watchAt(watch)
    const file = kernel.words[row + W.File]!
    let link = 0
    kernel.watch(file, wantOf(kernel.words[row + W.Events]!), (list) => this.link(watch, link++, list + MASK_WORDS))
    if (isLooked(kernel.fileWord(file, F.Kind))) this.link(watch, link, rowOf(kernel.words[row + W.Epoll]! - 1) + E.Looked)
  }
  /** Puts a watch first on the list whose first is at `head`. */
  private link(watch: number, link: number, head: number): void {
    const { kernel } = this
    const at = watchAt(watch) + W.Links + link * Link.WORDS
    const first = kernel.words[head]!
    kernel.set(at + Link.Head, head)
    kernel.set(at + Link.Next, first)
    kernel.set(at + Link.Previous, 0)
    if (first) kernel.set(this.linkOn(first, head) + Link.Previous, watch)
    kernel.set(head, watch)
  }
  private unlink(watch: number, link: number): void {
    const { kernel } = this
    const { words } = kernel
    const at = watchAt(watch) + W.Links + link * Link.WORDS
    const head = words[at + Link.Head]!
    if (head === 0) return
    const next = words[at + Link.Next]!
    const previous = words[at + Link.Previous]!
    if (next) kernel.set(this.linkOn(next, head) + Link.Previous, previous)
    kernel.set(previous ? this.linkOn(previous, head) + Link.Next : head, next)
    kernel.set(at + Link.Head, 0)
  }
  /** Where a watch keeps its neighbours on this list. */
  private linkOn(watch: number, head: number): number {
    const at = watchAt(watch) + W.Links
    return this.kernel.words[at + Link.Head] === head ? at : at + Link.WORDS
  }
  /** Epolls may watch each other, but not in a circle, and only so deep. */
  private isTooDeep(epoll: number, file: number): boolean {
    if (this.kernel.fileWord(file, F.Kind) !== (Kind.EPOLL as number)) return false
    const inner = this.kernel.fileWord(file, F.Target)
    return inner === epoll || this.depth(inner, epoll) + this.height(epoll) + 1 > DEEPEST
  }
  /** How many epolls are below, or more than allowed when `banned` is among them. */
  private depth(epoll: number, banned: number, level = 0): number {
    if (level > DEEPEST) return level
    let most = 0
    this.each((_, row) => {
      if (this.kernel.words[row + W.Epoll] !== epoll + 1) return
      const file = this.kernel.words[row + W.File]!
      if (this.kernel.fileWord(file, F.Kind) !== (Kind.EPOLL as number)) return
      const inner = this.kernel.fileWord(file, F.Target)
      most = Math.max(most, inner === banned ? DEEPEST + 1 : 1 + this.depth(inner, banned, level + 1))
    })
    return most
  }
  private height(epoll: number, level = 0): number {
    if (level > DEEPEST) return level
    let most = 0
    this.each((_, row) => {
      const file = this.kernel.words[row + W.File]!
      if (this.kernel.fileWord(file, F.Kind) !== (Kind.EPOLL as number) || this.kernel.fileWord(file, F.Target) !== epoll) return
      most = Math.max(most, 1 + this.height(this.kernel.words[row + W.Epoll]! - 1, level + 1))
    })
    return most
  }

  // News

  /** Something happened on a list: its watches may have something to tell. */
  private tell(list: number): void {
    const { words } = this.kernel
    const head = list + MASK_WORDS
    for (let watch = words[head]!; watch; watch = words[this.linkOn(watch, head) + Link.Next]!) this.ready(watch)
  }
  private ready(watch: number): void {
    const { kernel } = this
    const { words } = kernel
    const row = watchAt(watch)
    // After its one shot it tells nothing until it is set again.
    if (words[row + W.IsReady] || !(words[row + W.Events]! & ~SETTINGS)) return
    const epoll = rowOf(words[row + W.Epoll]! - 1)
    const last = words[epoll + E.LastReady]!
    kernel.set(row + W.IsReady, 1)
    kernel.set(row + W.NextReady, 0)
    kernel.set(row + W.PreviousReady, last)
    kernel.set(last ? watchAt(last) + W.NextReady : epoll + E.FirstReady, watch)
    kernel.set(epoll + E.LastReady, watch)
    kernel.wakeWaiters(epoll + E.Wait)
  }
  private unready(watch: number): void {
    const { kernel } = this
    const { words } = kernel
    const row = watchAt(watch)
    const epoll = rowOf(words[row + W.Epoll]! - 1)
    const next = words[row + W.NextReady]!
    const previous = words[row + W.PreviousReady]!
    kernel.set(next ? watchAt(next) + W.PreviousReady : epoll + E.LastReady, previous)
    kernel.set(previous ? watchAt(previous) + W.NextReady : epoll + E.FirstReady, next)
    kernel.set(row + W.IsReady, 0)
  }
  private newsOf(row: number, slot: number): number {
    const { words } = this.kernel
    const events = words[row + W.Events]!
    if (!(events & ~SETTINGS)) return 0
    return this.kernel.readiness(words[row + W.File]!, wantOf(events), slot) & (events | ALWAYS)
  }
  /** Nobody says when these are ready, so whoever waits looks at them. */
  private lookAtQuiet(epoll: number, slot: number): void {
    const { words } = this.kernel
    const head = rowOf(epoll) + E.Looked
    for (let watch = words[head]!; watch; watch = words[this.linkOn(watch, head) + Link.Next]!) {
      const row = watchAt(watch)
      if (words[row + W.IsReady] || this.newsOf(row, slot) === 0) continue
      // Whoever wants to hear only of changes has heard of it: looking at a timer that is due tells its list. Only
      // signals tell nobody.
      const isKnown = words[row + W.Events]! & EpollBit.ET && this.kernel.fileWord(words[row + W.File]!, F.Kind) !== (Kind.SIGNAL as number)
      if (!isKnown) this.ready(watch)
    }
  }

  /**
   * Answers how many events were told to `emit`, or `WOULD_BLOCK`. With `isLasting` the next event wakes `slot` in any
   * case, for page code, which goes on with other work instead of asking again until there is nothing.
   */
  wait(slot: number, fd: number, most: number, now: boolean, emit: (index: number, events: number, dataLow: number, dataHigh: number) => void, isLasting = false): number {
    return this.waitOn(slot, this.kernel.file(this.kernel.homeOf(slot), fd), most, now, emit, isLasting)
  }
  /** The same for the open file itself. */
  waitOn(slot: number, file: number, most: number, now: boolean, emit: (index: number, events: number, dataLow: number, dataHigh: number) => void, isLasting = false): number {
    const { kernel } = this
    return kernel.update(() => {
      if (file < 0) return -Errno.BADF
      if (kernel.fileWord(file, F.Kind) !== (Kind.EPOLL as number)) return -Errno.INVAL
      const epoll = kernel.fileWord(file, F.Target)
      kernel.beginAsking()
      this.lookAtQuiet(epoll, slot)
      const count = this.collect(epoll, slot, most, emit)
      if (now || (count > 0 && !isLasting)) return count
      const waits = kernel.waitOn(slot, rowOf(epoll) + E.Wait)
      return count > 0 ? count : waits
    })
  }
  private collect(epoll: number, slot: number, most: number, emit: (index: number, events: number, dataLow: number, dataHigh: number) => void): number {
    const { kernel } = this
    const { words } = kernel
    const row = rowOf(epoll)
    const last = words[row + E.LastReady]!
    let count = 0
    for (let watch = words[row + E.FirstReady]!; watch && count < most; watch = watch === last ? 0 : words[row + E.FirstReady]!) {
      const at = watchAt(watch)
      const events = words[at + W.Events]!
      const news = this.newsOf(at, slot)
      this.unready(watch)
      if (news !== 0) emit(count++, news, words[at + W.DataLow]!, words[at + W.DataHigh]!)
      if (news !== 0 && events & EpollBit.ONESHOT) kernel.set(at + W.Events, events & SETTINGS)
      // It is told again as long as it is so. Otherwise it waits for the next change.
      else if (news !== 0 && !(events & EpollBit.ET)) this.ready(watch)
      else kernel.watch(words[at + W.File]!, wantOf(events), nothing)
      kernel.savepoint()
    }
    return count
  }

  // As a file that others poll or watch

  readiness(file: number, want: number, slot: number): number {
    if (!(want & Access.Read)) return 0
    const { words } = this.kernel
    const epoll = this.kernel.fileWord(file, F.Target)
    this.lookAtQuiet(epoll, slot)
    let watch = words[rowOf(epoll) + E.FirstReady]!
    while (watch && this.newsOf(watchAt(watch), slot) === 0) watch = words[watchAt(watch) + W.NextReady]!
    this.unreadyBefore(epoll, watch)
    return watch ? Ready.In : 0
  }
  /**
   * Takes those before `first` from the list of an epoll, or all for 0, because they have nothing to tell any more. On the list they
   * would keep their next news from waking anybody. They go together: that notes one word for each, and there may be `MAX_WATCHES`.
   */
  private unreadyBefore(epoll: number, first: number): void {
    const { kernel } = this
    const { words } = kernel
    const head = rowOf(epoll) + E.FirstReady
    if (words[head] === first) return
    for (let watch = words[head]!; watch !== first; watch = words[watchAt(watch) + W.NextReady]!) {
      const row = watchAt(watch)
      kernel.set(row + W.IsReady, 0)
      // A pipe has to hear again that somebody wants room in it.
      kernel.watch(words[row + W.File]!, wantOf(words[row + W.Events]!), nothing)
    }
    kernel.set(head, first)
    kernel.set(first ? watchAt(first) + W.PreviousReady : rowOf(epoll) + E.LastReady, 0)
  }
  watch(file: number, _want: number, on: (list: number) => void): void {
    on(rowOf(this.kernel.fileWord(file, F.Target)) + E.Wait)
  }

  /** What is wrong with the rows, for tests. */
  audit(): string[] {
    const { words } = this.kernel
    const wrong: string[] = []
    const counts = new Int32Array(MAX_EPOLLS)
    this.each((watch, row) => {
      const epoll = words[row + W.Epoll]! - 1
      counts[epoll]!++
      if (!words[rowOf(epoll) + E.State]) wrong.push(`watch ${watch} of a closed epoll`)
      if (!words[FILE_BASE + words[row + W.File]! * F.WORDS + F.Kind]) wrong.push(`watch ${watch} on a closed file`)
      for (let link = 0; link < LINKS; link++) {
        const at = row + W.Links + link * Link.WORDS
        const head = words[at + Link.Head]!
        if (head === 0) continue
        const previous = words[at + Link.Previous]!
        if (words[previous ? this.linkOn(previous, head) + Link.Next : head] !== watch) wrong.push(`watch ${watch} is not on its list`)
      }
    })
    for (let epoll = 0; epoll < MAX_EPOLLS; epoll++) {
      const row = rowOf(epoll)
      if (!words[row + E.State]) continue
      if (words[row + E.Count] !== counts[epoll]) wrong.push(`epoll ${epoll} counts ${words[row + E.Count]} of ${counts[epoll]}`)
      let last = 0
      for (let watch = words[row + E.FirstReady]!; watch; last = watch, watch = words[watchAt(watch) + W.NextReady]!)
        if (words[watchAt(watch) + W.PreviousReady] !== last || !words[watchAt(watch) + W.IsReady]) wrong.push(`epoll ${epoll} has a broken list`)
      if (words[row + E.LastReady] !== last) wrong.push(`epoll ${epoll} ends in the wrong place`)
    }
    return wrong
  }
}
/** Bits that say how to tell, not what. */
const SETTINGS = EpollBit.ET | EpollBit.ONESHOT | EpollBit.EXCLUSIVE
const WITH_EXCLUSIVE = Ready.In | Ready.Out | ALWAYS | EpollBit.WAKEUP | EpollBit.ET | EpollBit.EXCLUSIVE
/** Only a new watch, not on another epoll, and only with these. */
const mayBeExclusive = (op: number, kind: number, events: number): boolean =>
  op === Ctl.ADD && kind !== (Kind.EPOLL as number) && (events & ~WITH_EXCLUSIVE) === 0
const nothing = (): void => {}
/** Files, directories and devices are always ready, and Linux refuses to watch them. */
const canWatch = (kind: number): boolean => (kind >= (Kind.TERMINAL as number) && kind !== (Kind.FOLDER as number)) || (kind > 0 && kind < 4)
const isLooked = (kind: number): boolean => kind === (Kind.TIMER as number) || kind === (Kind.SIGNAL as number) || kind === (Kind.EPOLL as number)

/** A descriptor for a new object, or an errno with everything of this update taken back. */
export function newFileFor(kernel: Kernel, slot: number, kind: Kind, object: number, flags: number, fdFlags: number): number {
  const file = kernel.newFile(kind as number, object, flags)
  if (file !== NONE && kind === Kind.SOCKET) kernel.setMaker(file, slot)
  const fd = file === NONE ? -Errno.NFILE : kernel.bind(slot, 0, file, fdFlags)
  if (fd < 0) kernel.undoAll()
  return fd
}
