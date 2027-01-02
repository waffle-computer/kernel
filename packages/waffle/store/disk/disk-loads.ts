import { Errno } from "../../kernel/tables/files.ts"
import {
  Head,
  type Layout,
  LOAD_HASH,
  LOAD_LIST,
  LOAD_TABLE,
  LOAD_NAMES,
  LOAD_ROOM,
  LoadField,
  LoadState,
  ROOM_TRIES,
} from "../../kernel/tables/store.ts"
import { Flag } from "./head-values.ts"
import { isDirty } from "../../kernel/tables/disk.ts"
import { type DiskFile, HandleLost } from "./disk-file.ts"
import type { Helpers } from "./helpers.ts"

const aboutNames = (first: number): boolean =>
  first === LOAD_NAMES || first === LOAD_HASH || first === LOAD_TABLE

/** What a cold page needs: someone who can read the disk. */
export interface PageLoader {
  /** Bring pages of an inode into memory. 0, or -errno. */
  load(ino: number, firstPage: number, count: number): number
  /** Bring a directory's names and inodes into memory. With `hash`, ask only for names with that hash. 0, or -errno. */
  names(directory: number, hash?: number): number
  /** Let so many pages be free, for a file of a volume in memory. 0, or -errno. Without it, only a commit makes room. */
  room?(pages: number): number
}

/** What bringing something into memory needs of the disk. */
export interface LoadSource {
  readonly file: DiskFile
  readonly cache: Helpers["cache"]
  readonly names: Helpers["names"]
  readonly listings: Helpers["listings"]
  /** Some of `count` pages, from the first one that is not in memory on. */
  load(ino: number, first: number, count: number): number
  /** Give the tree everything that was taken from memory. False when the disk lacks what that needs, and this file is among the changes. */
  updateTree(ino: number): boolean
  /** Looking around in a large volume leads through most of the tree. Its nodes leave memory again here. */
  trim(): void
  /** Write what has changed, so that it can leave memory. */
  putDown(): void
  /** The disk takes nothing now, so nothing can leave memory by being written. */
  isStuck(): boolean
  /** A flush has returned for all that was written. */
  isFlushed(): boolean
  placesForMapped(): number | undefined
  placesInSave(): number
}

/** For a store in the disk Worker itself, which knows when nothing may be written. */
export interface OwnLoader extends PageLoader {
  room(pages: number): number
  /** The last time there was none, but pages stay for programs that have asked for them. */
  isRoomKept(): boolean
  /** The same without a write: only pages that are saved leave, and none before the flush of the last ones that were written. */
  savedRoom(pages: number): number
  /** So many pages mapped files may change before the next save, in the last one. `undefined`: none yet, but perhaps after it. */
  placesForMapped(): number | undefined
  /** The same in every other save. To find some it may write and save what has changed. */
  placesInSave(): number
}

/** Answers the programs that wait for pages or names that are only on disk. */
export class DiskLoads {
  /** Called after waiting programs got their answer. */
  onAnswered: () => void = () => {}
  private answered = 0
  /** The request at which the file ended last. */
  private endedAt: readonly number[] = []
  constructor(
    private readonly w: Int32Array,
    private readonly at: Layout,
    private readonly source: LoadSource,
  ) {}

  /** The same for a store in this Worker, as the tests have it. */
  readonly loader: OwnLoader = {
    load: (ino, first, count) => this.read(ino, first, count),
    names: (directory, hash) => {
      const first = hash === undefined ? LOAD_NAMES : LOAD_HASH
      return this.withRoom(first, (saved) => this.bring(directory, first, hash ?? 0, saved))
    },
    room: (pages) => this.withRoom(LOAD_ROOM, () => this.bring(0, LOAD_ROOM, pages), pages),
    isRoomKept: () => this.source.cache.keepsSome,
    savedRoom: (pages) =>
      this.source.isFlushed() ? this.bring(0, LOAD_ROOM, pages) : -Errno.NOSPC,
    placesForMapped: () => this.source.placesForMapped(),
    placesInSave: () => this.source.placesInSave(),
  }

  /**
   * Answer everybody who waits. In the middle of a commit, those for whom there is no room have to wait. When there would be some but for
   * pages that stay for others, the first one that finds none waits until these had their turn, and all others wait for that one. So
   * no new pages stay meanwhile, and whoever needs much room at once gets its answer too.
   */
  serve(mayCommit = true): boolean {
    const { answered, w } = this
    const from = this.firstLeft ?? Head.LOADS
    this.firstLeft = undefined
    try {
      this.serveRows(from, this.at.undo, mayCommit)
      this.serveRows(Head.LOADS, from, mayCommit)
    } finally {
      if (this.answered > answered) this.onAnswered()
    }
    if (this.firstLeft === undefined) Atomics.store(w, Head.ROOM_AWAITED, Flag.DOWN)
    return this.answered > answered
  }
  /** The question for which all others wait. */
  private firstLeft: number | undefined
  private serveRows(from: number, end: number, mayCommit: boolean): void {
    for (let at = from; at < end && this.firstLeft === undefined; at += LoadField.WORDS) {
      if (Atomics.load(this.w, at + LoadField.STATE) !== LoadState.ASKED) continue
      const errno = this.loadOrWait(at, mayCommit)
      if (errno === undefined) continue
      if (errno !== -Errno.NOSPC) this.answer(at, errno)
      else if (this.keepsSome(at)) this.firstLeft = at
      else if (mayCommit) this.answer(at, errno)
    }
  }
  /** Whether others keep the room that this question needs. A listing has pages of its own, so nothing else ever keeps it waiting. */
  private keepsSome(at: number): boolean {
    return this.w[at + LoadField.FIRST] === LOAD_LIST || this.source.cache.keepsSome
  }
  /** As `loadFor`. When pages stay for others and there is no room, whoever has had its turn wakes this Worker from now on. */
  private loadOrWait(at: number, mayCommit: boolean): number | undefined {
    const { w } = this
    const errno = this.loadFor(at, mayCommit)
    if (errno !== -Errno.NOSPC || !this.keepsSome(at)) return errno
    if (w[Head.ROOM_AWAITED] !== Flag.DOWN) return errno
    Atomics.store(w, Head.ROOM_AWAITED, Flag.UP)
    // Somebody may have had its turn just before that.
    return this.loadFor(at, mayCommit)
  }
  private answer(at: number, errno: number): void {
    const w = this.w
    this.answered++
    w[at + LoadField.ERRNO] = errno
    Atomics.store(w, at + LoadField.STATE, LoadState.DONE)
    Atomics.notify(w, at + LoadField.STATE)
  }

  /** A tree that lacks changes would bring back what programs have cut off, and not have what they have written. */
  private read(ino: number, first: number, count: number, saved = false): number {
    const { source } = this
    if (!source.updateTree(ino)) return -Errno.IO
    if (aboutNames(first)) return source.names.bring(ino, first, count, saved || source.isStuck())
    return source.load(ino, first, count)
  }
  /** What is behind a cookie in this directory, for the question in the row at `at`. */
  private list(at: number, ino: number, cookie: number): number {
    const { source } = this
    if (!source.updateTree(ino)) return -Errno.IO
    source.names.asked(ino)
    const errno = source.listings.answer((at - Head.LOADS) / LoadField.WORDS, ino, cookie)
    source.trim()
    return errno
  }
  private bring(ino: number, first: number, count: number, saved = false): number {
    const { cache } = this.source
    if (first === LOAD_ROOM) return count > 0 && cache.hasRoom(count) ? 0 : -Errno.NOSPC
    const errno = this.read(ino, first, count, saved)
    this.source.trim()
    return errno
  }

  /**
   * What is not written yet cannot leave memory. When all is like that, write it first: a read must not fail for lack of
   * room. Programs go on meanwhile and may take what came free, so once is not always enough.
   */
  private withRoom(first: number, bring: (saved: boolean) => number, count?: number): number
  private withRoom(
    first: number,
    bring: (saved: boolean) => number,
    count: number,
    at: number,
  ): number | undefined
  private withRoom(
    first: number,
    bring: (saved: boolean) => number,
    count = 0,
    at?: number,
  ): number | undefined {
    let errno = bring(false)
    for (let tries = 0; errno === -Errno.NOSPC && tries < ROOM_TRIES; tries++) {
      const mayHelp = isDirty(this.w)
      this.source.putDown()
      // The save can itself serve this row. Don't compose another answer for a
      // finished call or apply this request's retry policy to a different one.
      if (at !== undefined && !this.stillAsked(at, first, count)) return undefined
      // Whoever needs rows and no pages looks for itself.
      if (first === LOAD_ROOM && count === 0) return 0
      errno = bring(true)
      if (!mayHelp || this.source.isStuck()) break
    }
    return errno === -Errno.NOSPC && aboutNames(first) ? -Errno.NOMEM : errno
  }

  private stillAsked(at: number, first: number, count: number): boolean {
    const { w } = this
    return (
      Atomics.load(w, at + LoadField.STATE) === LoadState.ASKED &&
      w[at + LoadField.FIRST] === first &&
      w[at + LoadField.COUNT] === count
    )
  }
  private loadFor(at: number, mayCommit: boolean): number | undefined {
    const bring = (saved: boolean): number => this.bringFor(at, saved)
    return mayCommit
      ? this.withRoom(this.w[at + LoadField.FIRST]!, bring, this.w[at + LoadField.COUNT]!, at)
      : bring(false)
  }
  private bringFor(at: number, saved: boolean): number {
    const w = this.w
    const [ino, first, count] = [
      w[at + LoadField.INODE]!,
      w[at + LoadField.FIRST]!,
      w[at + LoadField.COUNT]!,
    ]
    // Another part of a directory is another place. For pages the count gets smaller with each try.
    const question = [at, ino, first, first === LOAD_LIST || aboutNames(first) ? count : 0]
    const isAgain = question.every((word, i) => word === this.endedAt[i])
    // A loss during the preceding save says nothing about this place. Always
    // check before a retry. For a fresh hash lookup the tree can already have
    // everything, and an open handle records whether the save lost it.
    const { file } = this.source
    if (first !== LOAD_HASH || isAgain || file.isLost !== false) file.getSize()
    // A page read ahead may have ended the handle. Retry the requested page alone.
    // Negative first values identify other requests, whose counts can be hashes or cookies.
    const most = isAgain && first >= 0 ? 1 : count
    try {
      const errno =
        first === LOAD_LIST ? this.list(at, ino, count) : this.bring(ino, first, most, saved)
      // This place can be read. If the file ends here once more, that is another story.
      if (isAgain) this.endedAt = []
      return errno
    } catch (error) {
      if (!(error instanceof HandleLost)) throw error
      // When the same one ends it twice in a row, the disk cannot read this place, and everybody else has to go on.
      this.endedAt = question
      if (isAgain) this.answer(at, -Errno.IO)
      throw error
    }
  }
}
