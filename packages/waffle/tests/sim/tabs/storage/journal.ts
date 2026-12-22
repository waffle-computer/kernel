/** What the workspace may hold, by the entries that pages saved in it. */
export class Journal {
  private asked = 0
  private kept = 0

  /** The next entry, which a page now asks its filesystem to save. */
  next(): number {
    this.asked += 1
    return this.asked
  }

  /** The filesystem promised to keep `entry`. */
  promised(entry: number): void {
    this.kept = Math.max(this.kept, entry)
  }

  /** The site's data is gone. */
  cleared(): void {
    this.kept = 0
  }

  /** What is wrong with a page that reads `found`, if anything. */
  mismatch(found: number): string | undefined {
    if (found < this.kept) return `entry ${this.kept} was promised, and ${found} is there`
    if (found > this.asked) return `entry ${found} is there, and ${this.asked} was the last`
    return undefined
  }
}
