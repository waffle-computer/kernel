import { Answer, type RustCore } from "../../core.ts"
import { Pages } from "../calls.ts"
import type { SavePages } from "./rescue.ts"

/** What the disk Worker's saves of mapped files may do until the disk's next save. */
export class Allowance {
  /** To make room, changed pages may be written. */
  mayWrite = true
  /** So many more pages of files may change. With none left, an ordinary save asks the disk for more. */
  private places = 0
  /** The disk has none, and its next save doesn't help. */
  isFull = false
  /** It has given some since `begin`. */
  wasGiven = false

  /** While `work` runs nothing is written, and only so many pages change. `undefined`: none yet, but perhaps after the next save. */
  during(places: number | undefined, work: () => void): void {
    this.mayWrite = false
    this.give(places)
    try {
      work()
    } finally {
      this.mayWrite = true
      this.begin()
    }
  }
  /** What the disk has said before doesn't count any more. */
  begin(): void {
    this.places = 0
    this.isFull = false
    this.wasGiven = false
  }
  give(places: number | undefined): void {
    this.places = places ?? 0
    this.isFull = places === 0
    this.wasGiven ||= this.places > 0
  }
  get isUsedUp(): boolean {
    return this.places === 0
  }

  /** The same core, but each page that a save changes counts, also one that is free or in memory already. */
  limit(core: RustCore): RustCore {
    const save = core.kernel.mapping_pages as SavePages
    const mapping_pages: SavePages = (caller, part, action, first, count, stamp) => {
      const takes = action === Pages.Save ? count : 0
      if (takes > this.places) return Answer.NEEDS
      const done = save(caller, part, action, first, count, stamp)
      if (takes > 0 && done > 0) this.places -= done
      return done
    }
    return Object.create(core, { kernel: { value: { ...core.kernel, mapping_pages } } }) as RustCore
  }
}
