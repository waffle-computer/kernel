/** One entry that a page asked its filesystem to save. */
interface Save {
  readonly askedAt: number
  /** The filesystem promised to keep it. */
  promisedAt: number | undefined
  /** It reaches the files by now, or never. */
  overAt: number | undefined
}

/**
 * What the workspace may hold, by the entries that pages saved in it. Saves that overlap may reach
 * the files in any order.
 */
export class Journal {
  /** Counts everything that happens here, to tell what came first. */
  private moment = 0
  private lastEntry = 0
  private readonly saves = new Map<number, Save>()

  /** The next entry, which a page now asks its filesystem to save. */
  next(): number {
    this.lastEntry += 1
    const askedAt = this.now()
    this.saves.set(this.lastEntry, { askedAt, promisedAt: undefined, overAt: undefined })
    return this.lastEntry
  }

  promised(entry: number): void {
    const save = this.saves.get(entry)
    if (save) save.promisedAt = this.now()
  }

  /** The save of `entry` ended, whether it worked or not. */
  over(entry: number): void {
    const save = this.saves.get(entry)
    if (save) save.overAt = this.now()
  }

  /** The site's data is gone. */
  cleared(): void {
    this.saves.clear()
  }

  now(): number {
    this.moment += 1
    return this.moment
  }

  /** What is wrong with a page that asked at `since` for the last entry and reads `found`, if anything. */
  mismatch(found: number, since: number): string | undefined {
    if (found > this.lastEntry) return `entry ${found} is there, and ${this.lastEntry} was the last`
    const foundOver = this.saves.has(found) ? (this.saves.get(found)!.overAt ?? Infinity) : 0
    for (const [entry, { askedAt, promisedAt }] of this.saves) {
      const isKept = promisedAt !== undefined && promisedAt < since
      if (isKept && entry !== found && foundOver < askedAt)
        return `entry ${entry} was promised, and ${found} is there`
    }
    return undefined
  }
}
