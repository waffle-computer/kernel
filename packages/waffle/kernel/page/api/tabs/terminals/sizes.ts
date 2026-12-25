/** Which of several people who look at one terminal decides its size. As in tmux, that is whoever typed last. */
import type { Size } from "../../../own/terminals.ts"

export class Sizes<Who extends object> {
  private readonly sizes = new Map<Who, Size>()
  /** Who has typed, the last one first. */
  private typists: Who[]
  private now: Size | undefined

  /** `first` decides until somebody else types. `apply` gives the terminal its size. */
  constructor(
    first: Who,
    private readonly apply: (size: Size) => void,
  ) {
    this.typists = [first]
  }
  /** Counts as soon as this one has typed. */
  resize(who: Who, size: Size): void {
    this.sizes.set(who, size)
    this.adjust()
  }
  typed(who: Who): void {
    if (this.typists[0] === who) return
    this.typists = [who].concat(this.typists.filter((other) => other !== who))
    this.adjust()
  }
  /** The one who typed before decides again. */
  leave(who: Who): void {
    this.sizes.delete(who)
    this.typists = this.typists.filter((other) => other !== who)
    this.adjust()
  }
  private adjust(): void {
    const [last] = this.typists
    const size = last && this.sizes.get(last)
    if (!size || (size.rows === this.now?.rows && size.cols === this.now.cols)) return
    this.now = size
    this.apply(size)
  }
}
