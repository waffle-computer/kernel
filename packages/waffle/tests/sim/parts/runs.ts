/** Bytes that programs hand on, as pieces that count on. Every byte says who wrote it, and which of its letters it is. */

/** Rings and blocks have a power of two bytes, so a byte from another place in them is another letter. */
export const LETTERS = 31
export interface Run {
  readonly writer: number
  readonly first: number
  readonly length: number
}

/** Two that count on are one. */
export function joined(runs: readonly Run[]): readonly Run[] {
  const all: Run[] = []
  for (const { writer, first, length } of runs) {
    const last = all.at(-1)
    const isMore = last?.writer === writer && (last.first + last.length - first) % LETTERS === 0
    if (isMore) all[all.length - 1] = { ...last, length: last.length + length }
    else all.push({ writer, first: first % LETTERS, length })
  }
  return all
}
export const textOf = (runs: readonly Run[]): string =>
  runs.map(({ writer, first, length }) => `${length} of ${writer} from ${first}`).join(", ")

/** What was put in and has not come out yet, the oldest first. */
export class Queue {
  private readonly runs: Run[] = []
  held = 0
  put(runs: readonly Run[]): void {
    for (const run of runs) {
      this.runs.push(run)
      this.held += run.length
    }
  }
  /** Its last put was undone. */
  putBack(length: number): void {
    for (let left = length; left > 0 && this.runs.length > 0;) {
      const run = this.runs.pop()!
      const count = Math.min(left, run.length)
      left -= count
      this.held -= count
      if (count < run.length) this.runs.push({ ...run, length: run.length - count })
    }
  }
  /** Of what somebody took, so many bytes at its end were not taken after all, or none of it was. */
  takeBack(runs: readonly Run[], length = Infinity): void {
    let left = length
    for (const run of runs.toReversed()) {
      if (left === 0) return
      const count = Math.min(left, run.length)
      this.runs.unshift({ ...run, first: run.first + run.length - count, length: count })
      this.held += count
      left -= count
    }
  }
  /** Takes the oldest bytes, or as many as there are. */
  take(length: number): readonly Run[] {
    const taken: Run[] = []
    for (let left = length; left > 0 && this.runs.length > 0;) {
      const run = this.runs.shift()!
      const count = Math.min(left, run.length)
      taken.push({ ...run, length: count })
      left -= count
      this.held -= count
      if (count < run.length)
        this.runs.unshift({ ...run, first: run.first + count, length: run.length - count })
    }
    return taken
  }
}
