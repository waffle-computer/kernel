import type { Past } from "./tab.ts"
import { NS_PER_MS } from "./times.ts"
import type { Clock } from "./volume-program.ts"

const msOf = (ns: bigint): number => Number(ns / NS_PER_MS)
/** What the clock says at the start of every run. */
export const FIRST_DATE = Date.UTC(2026, 0, 1)
/** What a program calls the present moment, in ms since 1970. */
export const dateOf = ({ now, ahead }: Clock): number => Math.floor(FIRST_DATE + now + ahead)

/** One state that the volume once had. */
export interface State {
  /** A line for each name. */
  readonly lines: readonly string[]
  /** When it changed last, in nanoseconds, or 0. */
  readonly changedAt: bigint
  /** What each file has, as something that is the same only as long as nobody has written to it. */
  contents(): ReadonlyMap<string, unknown>
  /** What the volume calls its files, but for those that were written after a power cut. */
  numbers(): readonly number[]
}
const NOTHING: State = {
  lines: [],
  changedAt: 0n,
  contents: () => new Map(),
  numbers: () => [],
}
function stateIn(past: Past, version: number): State {
  const model = past.stateAt(version)
  return {
    lines: past.pictureAt(version).split("\n").filter(Boolean),
    changedAt: model.changedAt,
    contents: () => model.contents(),
    numbers: () => model.numbers(),
  }
}

type Row = readonly State[]
/** A state that a mount shows. */
export interface Match {
  readonly row: Row
  /** The newest one that looks like that. */
  readonly index: number
  /** It is one that a mount before could not show. */
  readonly isBack: boolean
}
interface Saved {
  readonly index: number
  readonly flush: number
}

/** What a volume may show, from what programs did and which flushes have returned. */
export class States {
  /** Oldest first. Before all others, the volume was not there. */
  private row: State[]
  private saved: readonly Saved[]
  /**
   * States that a mount could not show any more, by the last one of each row. A tree that was gone can come back: the next
   * one is written to the same blocks, and says the same if nothing has changed.
   */
  private readonly former: Row[] = []

  /** `certain`: no power cut can take back what so many of the first flushes brought. */
  constructor(past: Past, certain: number) {
    const versions = Array.from({ length: past.latest + 1 }, (_, version) => version)
    this.row = [NOTHING].concat(versions.map((version) => stateIn(past, version)))
    this.saved = [
      { index: past.savedBy(certain) + 1, flush: certain },
      { index: past.confirmed + 1, flush: Infinity },
    ]
  }

  get all(): Row {
    return this.row
  }
  get latest(): State {
    return this.row.at(-1)!
  }
  /** The last one that was called saved. */
  get confirmed(): number {
    return this.saved.at(-1)!.index
  }
  /** Saved by the flush with this number. */
  add(state: State, flush: number): void {
    this.row.push(state)
    this.saved = this.saved.concat({ index: this.row.length - 1, flush })
  }
  /** The last one that the disk has for certain, with what so many of the first flushes brought. */
  leastBy(certain: number): number {
    return Math.max(
      0,
      ...this.saved.filter(({ flush }) => flush <= certain).map(({ index }) => index),
    )
  }

  /** The newest row with such a state, first of those that have all that `least` is part of. */
  find(isLike: (state: State) => boolean, least: number): Match | undefined {
    const matches = [this.row as Row]
      .concat(this.former.toReversed())
      .map((row) => ({ row, index: row.findLastIndex(isLike), isBack: row !== this.row }))
      .filter(({ index }) => index >= 0)
    return matches.find((match) => this.isWhole(match, least)) ?? matches[0]
  }
  /** Whether nothing is missing of what is part of `least`. */
  isWhole({ row, index }: Match, least: number): boolean {
    return index >= least && row[least] === this.row[least]
  }

  /** From here on the volume is as in this match, and all of that is on the disk for certain. */
  goOnFrom({ row, index, isBack }: Match): void {
    if (isBack || index < row.length - 1) this.former.push(this.row)
    this.row = row.slice(0, index + 1)
    this.saved = [{ index, flush: 0 }]
  }
}

/** From when until when the last change of a state was made, in ms since 1970. */
export interface Span {
  readonly from: number
  readonly to: number
}
/** When each of these states got its last change. Where the volume has not said that, it was before the next change that it has told of. */
export const spansOf = (
  past: Past,
  versions: readonly number[],
  latest: number,
): readonly Span[] => {
  const states = past.upTo(past.latest).map(({ state }) => state)
  return versions.flatMap((version) => {
    const found = past.timesOf(version)
    if (found) return found
    const { changedAt, isTimeKnown } = states[version]!
    const from = msOf(changedAt)
    if (isTimeKnown) return { from, to: from }
    const next = states.slice(version + 1).find((state) => state.changedAt > changedAt)
    return { from, to: next ? msOf(next.changedAt) : latest }
  })
}

/**
 * Whether `ms` is when the last change was made of all that is left. Several states can look like that, and not every change
 * says its time, so it may be any until the next one that does.
 */
export function isTimeOf(
  ms: number,
  row: readonly State[],
  isLike: (state: State) => boolean,
): boolean {
  return row.some((state, index) => {
    if (!isLike(state) || ms < msOf(state.changedAt)) return false
    const next = row.slice(index + 1).find(({ changedAt }) => changedAt > state.changedAt)
    return ms <= (next ? msOf(next.changedAt) : Infinity)
  })
}
/**
 * Whether `ms` is when the last change was made before a commit that lacks something. The last state of `row` has all of that commit,
 * and the one at `least` was saved before it. Nobody knows here where the commit begins.
 */
export function isTimeBefore(
  ms: number,
  row: readonly Pick<State, "changedAt">[],
  least: number,
): boolean {
  const [before = 0, last = 0] = row.slice(-2).map(({ changedAt }) => msOf(changedAt))
  const isEarlier = ms < last || (ms === last && before === last)
  return isEarlier && ms >= msOf(row[Math.min(least, row.length - 1)]!.changedAt)
}
