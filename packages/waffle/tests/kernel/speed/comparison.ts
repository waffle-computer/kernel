/**
 * Compares two sides in rounds. In each round both open a new page and measure the same row at the same moment, so what
 * else the machine does meets both. Each has a browser to itself, and they change places after every round.
 */
import { loadavg } from "node:os"
import { type Row, Stage } from "./rows.ts"
import { type Estimate, estimate, meanOf, medianOf } from "./statistics.ts"
import type { Sample, Visitor } from "./visitor.ts"

/** What a comparison has to be able to find, and how long it may look. */
export interface Aim {
  /** A loss of this share. */
  readonly share: number
  readonly minutes: number
}
export const SHORT: Aim = { share: 0.1, minutes: 4.5 }
export const LONG: Aim = { share: 0.03, minutes: 55 }

export const Verdict = { Slower: "slower", Faster: "faster", Same: "no difference seen" } as const
export type Verdict = (typeof Verdict)[keyof typeof Verdict]

/** A loss that is so many standard errors above what is sure is found nine times out of ten. */
const LIKELY = 1.3
/** A large difference doesn't have to be known as well as a small one. */
const PART_OF_DIFFERENCE = 1 / 2
/** Then come new browsers. Firefox keeps the code of old pages for a while, and has no room for more after some 80. */
const ROUNDS_OF_BROWSER = 40
/** Fewer rounds often look alike by accident, and then seem to be known well. */
const FEWEST_ROUNDS = 12
/** Of the logarithm. A difference by more than half is no accident, also after a few rounds. */
const LARGE = 0.5
const MINUTE_MS = 60_000

/** How many times as long as before, and the standard error of that. */
export interface Ratio {
  readonly ratio: number
  readonly error: number
  readonly verdict: Verdict
}
export interface Compared {
  readonly row: Row
  /** Medians of what the Workers used, in milliseconds for one turn. */
  readonly before: number
  readonly after: number
  /** Of that. Other work on the machine changes it less than the time that passes. */
  readonly used: Ratio
  /** Of the time that passes, which has the waiting in it too. */
  readonly passed: Ratio
  readonly verdict: Verdict
  readonly rounds: number
  /** The smallest loss, as a share, that these rounds would have found. */
  readonly visible: number
}
export interface Comparison {
  readonly rows: readonly Compared[]
  /** Those without a difference where the wanted share could have escaped, because the time was over. */
  readonly unknown: readonly Compared[]
  readonly seconds: number
  readonly loads: readonly [least: number, most: number]
}

/** One time of both sides in every round. */
class Series {
  readonly before: number[] = []
  readonly after: number[] = []
  add(before: readonly number[], after: readonly number[]): void {
    this.before.push(meanOf(before))
    this.after.push(meanOf(after))
  }
  /** Of the logarithms, so that twice as long and half as long weigh the same. */
  estimate(): Estimate {
    return estimate(this.after.map((after, at) => Math.log(after / this.before[at]!)))
  }
  ratio(): Ratio {
    const { mean, error, sure } = this.estimate()
    const ratio = Math.exp(mean)
    return { ratio, error: ratio * error, verdict: verdictOf(mean, sure) }
  }
}
/** What the rounds have said about one row. */
export class RowSeries {
  private readonly used = new Series()
  private readonly passed = new Series()
  constructor(readonly row: Row) {}
  add([before, after]: Pair<readonly Sample[]>): void {
    this.used.add(before.map(cpuOf), after.map(cpuOf))
    this.passed.add(before.map(msOf), after.map(msOf))
  }
  isDone(share: number): boolean {
    const found = this.used.estimate()
    if (found.rounds < FEWEST_ROUNDS && Math.abs(found.mean) < LARGE) return false
    return (
      visibleTo(found) <= Math.max(Math.log1p(share), Math.abs(found.mean) * PART_OF_DIFFERENCE)
    )
  }
  result(): Compared {
    const found = this.used.estimate()
    const [used, passed] = [this.used.ratio(), this.passed.ratio()]
    return {
      row: this.row,
      before: medianOf(this.used.before),
      after: medianOf(this.used.after),
      used,
      passed,
      verdict: passed.verdict === Verdict.Slower ? passed.verdict : used.verdict,
      rounds: found.rounds,
      visible: Math.expm1(visibleTo(found)),
    }
  }
}
const cpuOf = ({ cpu }: Sample): number => cpu
const msOf = ({ ms }: Sample): number => ms
const visibleTo = ({ error, sure }: Estimate): number => sure + LIKELY * error
function verdictOf(mean: number, sure: number): Verdict {
  if (Math.abs(mean) <= sure) return Verdict.Same
  return mean > 0 ? Verdict.Slower : Verdict.Faster
}

export type Pair<T> = readonly [before: T, after: T]
/** The same two sides in each of two browsers. */
export type Browsers = Pair<Pair<Visitor>>
/** What one round has measured, by the name of the row. */
export type Round = ReadonlyMap<string, Pair<readonly Sample[]>>
/** How often a page runs each row that wants a warm one. */
export const Passes = { Usual: 12, WithToday: 2 } as const
/** The rows of a new page scatter most and take the least time, so they get so many rounds for one with all rows. */
const NEW_PAGES = 3

/** A row that is known well enough is left out of the rounds that follow. Who is faster has no part in that. */
export async function compare(
  openBrowsers: () => Promise<Browsers>,
  rows: readonly Row[],
  aim: Aim,
  passes: number,
  report: (round: Round) => void,
): Promise<Comparison> {
  const all = rows.map((row) => new RowSeries(row))
  const loads: number[] = []
  const started = performance.now()
  const end = started + aim.minutes * MINUTE_MS
  let open = all
  let browsers = await openBrowsers()
  for (let count = 0; open.length > 0 && performance.now() < end; count++) {
    if (count > 0 && count % ROUNDS_OF_BROWSER === 0) {
      await close(browsers)
      browsers = await openBrowsers()
    }
    const first = count % 2
    const pair = [browsers[first]![0], browsers[1 - first]![1]] as const
    const wanted = wantedIn(count, open)
    const round = await runRound(
      pair,
      wanted.map(({ row }) => row),
      passes,
    )
    report(round)
    for (const series of wanted) series.add(round.get(series.row.name)!)
    loads.push(loadavg()[0]!)
    open = open.filter((series) => !series.isDone(aim.share))
  }
  await close(browsers)
  return {
    rows: all.map((series) => series.result()),
    unknown: open
      .map((series) => series.result())
      .filter(({ verdict }) => verdict === Verdict.Same),
    seconds: (performance.now() - started) / 1000,
    loads: [Math.min(...loads), Math.max(...loads)],
  }
}
async function close(browsers: Browsers): Promise<void> {
  for (const [visitor] of browsers) await visitor.close()
}
/** Rounds with all rows, and between them some with those of a new page only. */
function wantedIn(count: number, open: readonly RowSeries[]): readonly RowSeries[] {
  if (count % NEW_PAGES === 0) return open
  const onNewPage = open.filter(({ row }) => row.stage !== Stage.Warm)
  return onNewPage.length > 0 ? onNewPage : open
}
async function runRound(pair: Pair<Visitor>, rows: readonly Row[], passes: number): Promise<Round> {
  const round = new Map(rows.map(({ name }) => [name, [[], []] as Pair<Sample[]>]))
  const both = <T>(work: (visitor: Visitor) => Promise<T>): Promise<[T, T]> =>
    Promise.all([work(pair[0]), work(pair[1])])
  const add = (row: Row, samples: Pair<Sample>): void =>
    samples.forEach((sample, at) => round.get(row.name)![at]!.push(sample))
  await both((visitor) => visitor.visit())
  const prompts = await both((visitor) => visitor.firstPrompt())
  for (const row of rows) {
    if (row.stage === Stage.Start) add(row, prompts)
    if (row.stage === Stage.New) add(row, await both((visitor) => visitor.measure(row)))
  }
  const warm = rows.filter(({ stage }) => stage === Stage.Warm)
  if (warm.length === 0) return round
  await both((visitor) => visitor.warmUp(warm))
  for (let pass = 0; pass < passes; pass++)
    for (const row of warm) add(row, await both((visitor) => visitor.measure(row)))
  return round
}
