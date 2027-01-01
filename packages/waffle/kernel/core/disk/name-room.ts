/** Which names may leave is decided under the lock. The disk Worker chooses the order and how many. */
import type { Given, PageCache } from "../../../store/disk/helpers.ts"
import { Errno, FileType } from "../../tables/files.ts"
import { TYPE_SHIFT } from "../../../store/log/records.ts"
import {
  Absent,
  AWAY_FIRST_PAGE,
  AWAY_PAGES,
  fileAt,
  FIRST_VOLUME,
  Head,
  InodeField as I,
  PAGE_WORDS,
} from "../../tables/store.ts"
import { isDirty } from "../../tables/disk.ts"
import { Leaving } from "../shared-numbers.ts"
import { AwayInRust } from "./away.ts"
import type { DiskCore, NameSeen } from "./disk.ts"
import type { NameLimits } from "./limits.ts"
import type { FreeRows } from "./names.ts"

const FIRST: NameSeen = { entry: 0, cookie: 0 }
const ENOUGH = 8
/** In place of a cookie until the directory is forgotten. */
const STOPPED = Infinity
/** Don't keep saving an open writer's changes while the same rows stay pinned. */
const RETRY_AFTER = 32
const enough = (free: FreeRows, wanted: FreeRows): boolean =>
  free.inodes >= wanted.inodes && free.entries >= wanted.entries
const missing = (free: FreeRows, wanted: FreeRows): FreeRows => ({
  inodes: Math.max(0, wanted.inodes - free.inodes),
  entries: Math.max(0, wanted.entries - free.entries),
})

/** A single order for whole directories, single names and the tables themselves. */
export class NameRoom {
  evicted = 0
  readonly here = new Map<number, number>()
  private readonly cursors = new Map<number, NameSeen>()
  private readonly readThrough = new Map<number, number>()
  private readonly away: AwayInRust
  private readonly low: FreeRows
  private readonly extra: FreeRows
  private readonly large: number
  private readonly few: number
  private last = 0
  private previous = 0
  constructor(
    private readonly core: DiskCore,
    private readonly given: Pick<Given, "at" | "w" | "index" | "isTreeCurrent">,
    cache: PageCache,
    private readonly limits: NameLimits,
  ) {
    this.away = new AwayInRust(core, given, cache)
    const { inodes, dentries } = given.at
    this.extra = { inodes: Math.floor(inodes / ENOUGH), entries: Math.floor(dentries / ENOUGH) }
    this.low = {
      inodes: Math.floor(this.extra.inodes / 2),
      entries: Math.floor(this.extra.entries / 2),
    }
    this.large = Math.floor(inodes / 4)
    this.few = Math.max(8, Math.floor(inodes / 32))
  }

  /** A save can add other directories at the end. Remember the last two questions separately. */
  asked(file: number, row: number): void {
    if (!this.directory(file, row)) return
    this.here.delete(file)
    this.here.set(file, row)
    if (file === this.last) return
    this.previous = this.last
    this.last = file
  }
  forget(file: number): void {
    this.here.delete(file)
    this.cursors.delete(file)
    this.readThrough.delete(file)
  }
  next(file: number): NameSeen {
    return this.cursors.get(file) ?? FIRST
  }
  /** Only the disk Worker can free the row or give its table back. */
  private directory(file: number, row: number): number {
    const { at, w } = this.given
    const inode = at.inode + row * I.WORDS
    if (fileAt(w, at, row) !== file || w[inode + I.VOLUME] !== FIRST_VOLUME) return 0
    return w[inode + I.MODE]! >>> TYPE_SHIFT === FileType.DIR ? inode : 0
  }

  // Tables leave only for other tables, never for rows.
  table(row: number, file: number, keep: number, late = false): number {
    const admit = (pages: number): boolean => this.admit(file, pages, keep, late)
    const errno = this.away.make(row, this.limits.tablePages, admit)
    if (errno === 0) this.here.set(file, row)
    return errno
  }
  private pages(file: number, row: number): number {
    const inode = this.directory(file, row)
    if (!inode) return 0
    const { w, at } = this.given
    const table = w[inode + I.AWAY]!
    return table === 0 ? 0 : AWAY_FIRST_PAGE + w[at.page + table * PAGE_WORDS + AWAY_PAGES]!
  }
  private admit(file: number, pages: number, keep: number, late: boolean): boolean {
    const { tablePagesLimit, tablePagesMost } = this.limits
    let total = pages
    for (const [other, row] of this.here) if (other !== file) total += this.pages(other, row)
    if (late || !this.given.isTreeCurrent()) return total <= tablePagesMost
    for (const [other, row] of this.here) {
      if (total <= tablePagesLimit) break
      if (other === file || other === this.last || other === this.previous) continue
      const size = this.pages(other, row)
      if (!size) continue
      if (!this.release(row, other, keep)) {
        // A table may have grown before a program pinned one of the remaining names.
        total += this.pages(other, row) - size
        continue
      }
      total -= size
      this.forget(other)
      this.left()
    }
    return total <= tablePagesMost
  }

  private release(row: number, file: number, keep: number): boolean {
    const result = this.core.letAwayGo(row, file, keep)
    if (result !== -Errno.AGAIN) return result === Leaving.Gone
    const { w, at } = this.given
    const inode = at.inode + row * I.WORDS
    const here = w[inode + I.COUNT]! - w[inode + I.AWAY_COUNT]!
    const free = { inodes: 0, entries: 0 }
    this.some(row, file, keep, free, { inodes: here, entries: here }, 0, here, true)
    return this.core.letAwayGo(row, file) === Leaving.Gone
  }

  /** A lone lookup doesn't start a scan. A different directory has its own place. */
  follows(file: number, cookie: number): boolean {
    const previous = this.readThrough.get(file)
    if (previous === STOPPED) return false
    this.readThrough.set(file, cookie)
    return previous === cookie - 1
  }

  /** Repeatedly losing the handle at the same bad neighbour would end
   * the volume even if every requested name was readable. */
  stopReadingAhead(file: number): void {
    this.readThrough.set(file, STOPPED)
  }

  /** Keep the usual eighth for other calls. If this directory has at least
   * that much itself, one batch of its older names may trade places with
   * its neighbours. Never take another directory's rows or rebuild a table. */
  forNeighbours(row: number, file: number, keep: number, wanted: FreeRows): FreeRows {
    const free = this.core.countFreeRows({
      inodes: this.extra.inodes + wanted.inodes,
      entries: this.extra.entries + wanted.entries,
    })
    const spare = missing(this.extra, free)
    if (enough(spare, wanted) || !this.given.isTreeCurrent()) return spare
    const inode = this.directory(file, row)
    const { w } = this.given
    if (!inode || w[inode + I.ABSENT] !== Absent.SOME) return spare
    if (w[inode + I.COUNT]! - w[inode + I.AWAY_COUNT]! < this.extra.inodes) return spare
    const most = Math.min(this.limits.atOnce, wanted.inodes)
    const { next, made } = this.core.letSomeGo(
      row,
      file,
      keep,
      this.next(file),
      0,
      most,
      missing(spare, wanted),
    )
    this.cursors.set(file, next)
    if (made.entries > 0) this.credit(spare, made)
    return spare
  }

  private nextReserveTry = 0
  tidy(): void {
    // A routine save needn't break up a directory somebody is listing.
    // Wait for half the reserve to be spent before refilling it.
    const free = this.core.countFreeRows(this.extra)
    const ready = enough(free, this.low) ? enough(free, this.extra) : this.makeRoom(this.extra)
    // If a save couldn't recover the reserve, allow another attempt after
    // more names have moved. A closed file may have changed without a rename.
    this.nextReserveTry = ready ? 0 : this.evicted + RETRY_AFTER
  }
  /** `keep` is the directory that is coming whole, if any. */
  makeRoom(wanted: FreeRows, keep = 0, afterSave = true): boolean {
    if (enough(this.core.countFreeRows(wanted), wanted)) return true
    const most = {
      inodes: wanted.inodes + this.extra.inodes,
      entries: wanted.entries + this.extra.entries,
    }
    const free = this.core.countFreeRows(most)
    if (!this.given.isTreeCurrent()) return false
    // Let children leave before their parents. A whole directory takes last names only
    // until it fits, or two such reads could keep a concurrent rename from finishing.
    while (!enough(free, most)) {
      const before = this.evicted
      this.pass(free, most, keep, this.few)
      this.wholeDirectories(free, most, keep)
      this.pass(free, keep ? wanted : most, keep, 0)
      if (before === this.evicted) break
    }
    // The two names of a rename can displace each other even though each
    // fits alone. A save releases the rows of unsaved removals.
    const reserve = !afterSave && this.evicted >= this.nextReserveTry && isDirty(this.given.w)
    const need = reserve ? most : wanted
    return enough(this.core.countFreeRows(need), need)
  }
  /** All eligible small directories, in order. Tests also use this to make entire paths cold. */
  wholeDirectories(free: FreeRows, target: FreeRows, keep: number): void {
    if (!this.given.isTreeCurrent()) return
    for (const [file, row] of this.here) {
      if (enough(free, target)) break
      const inode = this.directory(file, row)
      if (!inode) continue
      const { w } = this.given
      if (w[inode + I.COUNT]! > this.large || w[inode + I.ABSENT] !== Absent.NONE) continue
      this.whole(row, file, keep, free)
    }
  }
  /** First single names above the reserve, finally any remaining name. */
  private pass(free: FreeRows, target: FreeRows, keep: number, left: number): void {
    const { w } = this.given
    for (const [file, row] of this.here) {
      if (enough(free, target)) break
      const inode = this.directory(file, row)
      if (!inode || w[inode + I.ABSENT] === Absent.ALL) {
        this.forget(file)
        continue
      }
      const count = w[inode + I.COUNT]!
      const single = count > this.large || w[inode + I.ABSENT] === Absent.SOME
      if (!single && left > 0) continue
      const here = count - w[inode + I.AWAY_COUNT]!
      if (here > left) this.some(row, file, keep, free, target, left, here)
    }
  }
  private whole(row: number, file: number, keep: number, free: FreeRows): void {
    const { leaving, made } = this.core.letNamesGo(row, file, keep)
    if (leaving !== Leaving.Stays) this.forget(file)
    if (leaving === Leaving.Gone) this.credit(free, made)
  }
  private some(
    row: number,
    file: number,
    keep: number,
    free: FreeRows,
    target: FreeRows,
    left: number,
    here: number,
    releasing = false,
  ): void {
    // One trip around this directory, even if programs keep adding names between holds.
    let remade = false
    while (here > 0 && !enough(free, target)) {
      const most = Math.min(this.limits.atOnce, here)
      const { looked, next, made } = this.core.letSomeGo(
        row,
        file,
        keep,
        this.next(file),
        left,
        most,
        missing(free, target),
      )
      this.cursors.set(file, next)
      if (made.entries > 0) this.credit(free, made)
      if (looked === -Errno.NOSPC) {
        // Rebuilding the table being released must not start another round of releases.
        if (remade || this.table(row, file, keep, releasing) !== 0) break
        remade = true
        Object.assign(free, this.core.countFreeRows(target))
        continue
      }
      if (looked < most) break
      here -= looked
    }
  }
  private credit(free: FreeRows, made: FreeRows): void {
    free.inodes += made.inodes
    free.entries += made.entries
    this.left()
  }
  private left(): void {
    this.given.w[Head.NAMES_OUT] = ++this.evicted
  }
}
