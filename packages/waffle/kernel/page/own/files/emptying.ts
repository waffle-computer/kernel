/**
 * Takes a directory away with all that is in it, for `filesystem.remove()` and for a folder's `unlink`. No link is followed. What is
 * below is found from the open directory that it is in, so it doesn't matter where somebody moves that meanwhile, as with `rm -rf`.
 *
 * Only the lowest directories stay open, because a tree can be deeper than the page may have files open. The way back to one that was
 * closed is `..`, and it has to be the same directory. The library of `rm` does that too (`fts_safe_changedir` in Gnulib's `fts.c`).
 */
import { type FileFacts, FileType, OpenFlag, StoreErrno } from "../../../core.ts"
import { type Listed, namesIn } from "./listing.ts"
import { isSameFile } from "./rights.ts"
import { failure, must, type Steps } from "./steps.ts"

/** Somebody who fills a directory all the time cannot keep the page busy forever. */
const TRIES = 5
/** So many stay open. In a tree that is not deeper, the way back can't be lost, whatever somebody else does meanwhile. */
const MOST_OPEN = 32
export const TO_EMPTY = OpenFlag.READ | OpenFlag.DIRECTORY | OpenFlag.NOFOLLOW
const UP = ".."
/** Nothing has the name by now, or something else. The next look at the directory above finds what. */
const REPLACED: ReadonlySet<number> = new Set([
  StoreErrno.NOENT,
  StoreErrno.ISDIR,
  StoreErrno.NOTDIR,
  StoreErrno.LOOP,
])

/** What goes, by its name. Each call is one hold of the lock, and an errno is below zero. */
export interface Doomed {
  readonly name: string
  /** For whom all that is in it goes. Right once it is open. */
  readonly user: number
  open(): Promise<number>
  remove(): Promise<number>
}
/** A directory that is being emptied. */
interface Level {
  readonly name: string
  /** The open directory, or which one it was when it was closed. */
  at: number | FileFacts
  names: readonly Listed[]
  /** The place of the name that goes next, and how often what it leads to was emptied. */
  next: number
  tries: number
}

export class Emptying {
  /** From the top down, each one in the one before it. */
  private readonly levels: Level[] = []
  private tries = 0
  /** The highest place where the way back was lost. */
  private lostAt = Infinity

  constructor(
    private readonly steps: Steps,
    private readonly top: Doomed,
  ) {}

  /** True only when the top was removed here. False when nothing has its name in the end, because it can be somewhere else then. */
  async run(): Promise<boolean> {
    const { top } = this
    for (; ; this.tries++) {
      const errno = await top.remove()
      if (errno === 0) return true
      if (errno === -StoreErrno.NOENT) return false
      // Somebody can have put something into it since it was emptied.
      if (errno !== -StoreErrno.NOTEMPTY || this.tries === TRIES) throw failure(-errno, top.name)
      await this.empty(await top.open())
    }
  }
  private async empty(top: number): Promise<void> {
    const { levels } = this
    try {
      await this.enter(top, this.top.name)
      for (let level = levels.at(-1); level; level = levels.at(-1)) await this.goOn(level)
    } finally {
      await this.close(levels.splice(0))
    }
  }
  /** One name goes, or one level up. */
  private async goOn(level: Level): Promise<void> {
    const child = level.names[level.next]
    if (!child) return this.leave()
    const errno = await this.remove(level, child)
    if (errno === -StoreErrno.NOTEMPTY) {
      if (level.tries++ === TRIES) throw failure(-errno, child.name)
      return this.enter(await this.open(level, child.name), child.name)
    }
    if (errno !== 0 && !REPLACED.has(-errno)) throw failure(-errno, child.name)
    level.next++
    level.tries = 0
  }
  /**
   * Reads the names of a directory, all in one step. New ones come behind the last one, so whoever goes on reading may never come to the
   * end. Here they are for the next try, and so is a directory that nothing leads to now, because it can be back by then.
   */
  private async enter(handle: number, name: string): Promise<void> {
    if (REPLACED.has(-handle)) return
    const level: Level = { name, at: must(handle, name), names: [], next: 0, tries: 0 }
    this.levels.push(level)
    must(await this.steps.mayEmpty(handle), name)
    level.names = await namesIn(this.steps, handle, name)
    await this.closeHigher()
  }
  private async closeHigher(): Promise<void> {
    const level = this.levels.at(-1 - MOST_OPEN)
    if (typeof level?.at !== "number") return
    const seen = await this.steps.statOpen(level.at, level.name)
    await this.close([level])
    level.at = seen
  }
  /** Up to the directory above. There the name of this one is still the next one, so that it goes too. Who has lost the way begins again. */
  private async leave(): Promise<void> {
    const { levels } = this
    const above = levels.at(-2)
    const hasWay = !above || typeof above.at === "number" || (await this.reopen(above, above.at))
    if (!hasWay) this.loseWay()
    await this.close(levels.splice(hasWay ? -1 : 0))
  }
  /**
   * The next try counts as the first one when the way was never lost so high up. Somebody else removes the tree too then, and that comes
   * to an end.
   */
  private loseWay(): void {
    const { length } = this.levels
    if (length >= this.lostAt) return
    this.lostAt = length
    this.tries = 0
  }
  /**
   * False when the lowest directory is in another one by now, because somebody has moved it, or in none. A new directory can have the row
   * of the old one, but no volume gives a number twice.
   */
  private async reopen(above: Level, seen: FileFacts): Promise<boolean> {
    const { steps } = this
    const handle = await this.open(this.levels.at(-1)!, UP)
    above.at = must(handle, above.name)
    return isSameFile(await steps.statOpen(handle, above.name), seen)
  }

  private open(from: Level, name: string): Promise<number> {
    const { files } = this.steps
    const row = files.inoOf(from.at as number)
    return this.steps.attempt(
      () => files.open(row, name, TO_EMPTY, 0),
      this.top.user,
      (rust, acts) => rust.open(name, TO_EMPTY, 0, { acts, from: row }),
    )
  }
  private remove(from: Level, { name, type }: Listed): Promise<number> {
    const { files } = this.steps
    const row = files.inoOf(from.at as number)
    const isDirectory = type === FileType.DIR
    return this.steps.attempt(
      () => (isDirectory ? files.rmdir(row, name) : files.unlink(row, name)),
      this.top.user,
      (rust, acts) => {
        const beside = { acts, from: row }
        return isDirectory ? rust.rmdir(name, beside) : rust.unlink(name, beside)
      },
    )
  }
  private async close(levels: readonly Level[]): Promise<void> {
    const { files } = this.steps
    for (const { at, name } of levels)
      if (typeof at === "number") await this.steps.step(name, () => files.close(at))
  }
}
