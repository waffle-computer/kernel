import { RandomStream, type Seed } from "./random.ts"

/** Answers every choice a run leaves open. `0` is always the plainest answer. */
export interface Decisions {
  /** An integer in [0, options). Each stream counts on its own. */
  pick(stream: string, options: number): number
}

/** One choice as the trace records it. */
export type RecordedPick = readonly [stream: string, options: number, choice: number]

export class SeededDecisions implements Decisions {
  private readonly streams = new Map<string, RandomStream>()

  constructor(private readonly seed: Seed) {}

  pick(name: string, options: number): number {
    let stream = this.streams.get(name)
    if (!stream) {
      stream = new RandomStream(this.seed, name)
      this.streams.set(name, stream)
    }
    return stream.below(options)
  }
}

/** A choice that differs from the plainest: the `at`th pick of its stream. */
export interface Override {
  readonly stream: string
  readonly at: number
  readonly choice: number
}

function overrideKey(stream: string, at: number): string {
  return `${at} ${stream}`
}

/** Plain answers everywhere except at the overrides, so removing one leaves a legal schedule. */
export class OverrideDecisions implements Decisions {
  private readonly choices: ReadonlyMap<string, number>
  private readonly counts = new Map<string, number>()

  constructor(overrides: readonly Override[]) {
    this.choices = new Map(
      overrides.map(({ stream, at, choice }) => [overrideKey(stream, at), choice]),
    )
  }

  pick(stream: string, options: number): number {
    const at = this.counts.get(stream) ?? 0
    this.counts.set(stream, at + 1)
    return (this.choices.get(overrideKey(stream, at)) ?? 0) % options
  }
}

/** The overrides that reproduce `picks`. */
export function overridesOf(picks: readonly RecordedPick[]): readonly Override[] {
  const counts = new Map<string, number>()
  const overrides: Override[] = []
  for (const [stream, , choice] of picks) {
    const at = counts.get(stream) ?? 0
    counts.set(stream, at + 1)
    if (choice > 0) overrides.push({ stream, at, choice })
  }
  return overrides
}

/** The run being replayed did something its trace does not hold. */
export class ReplayDivergence extends Error {
  override readonly name = "ReplayDivergence"
}

/** Answers from a trace, and refuses a question the recorded run was not asked. */
export class RecordedDecisions implements Decisions {
  private next = 0

  constructor(private readonly picks: readonly RecordedPick[]) {}

  pick(stream: string, options: number): number {
    const recorded = this.picks[this.next]
    const asked = `${stream} of ${options}`
    if (!recorded) {
      throw new ReplayDivergence(`Decision ${this.next} (${asked}) is not in the trace`)
    }
    const [recordedStream, recordedOptions, choice] = recorded
    if (recordedStream !== stream || recordedOptions !== options) {
      throw new ReplayDivergence(
        `Decision ${this.next} was ${recordedStream} of ${recordedOptions}, but the replay asked for ${asked}`,
      )
    }
    if (!Number.isInteger(choice) || choice < 0 || choice >= options) {
      throw new ReplayDivergence(`Decision ${this.next} (${asked}) cannot be ${choice}`)
    }
    this.next += 1
    return choice
  }

  assertUsed(): void {
    const unused = this.picks.length - this.next
    if (unused > 0) throw new ReplayDivergence(`${unused} recorded decisions were never asked for`)
  }
}
