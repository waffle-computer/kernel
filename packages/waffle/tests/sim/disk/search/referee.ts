/** What a search needs of the world that it runs in. */
export interface Referee {
  /** A number from 0 to `count` - 1. 0 is always the plainest answer. */
  pick(count: number): number
  /** A line of the story, for whoever reads the trace. */
  note(what: string): void
  /** Something was looked at that this check is about. */
  checked(check: string): void
  /** A state that is rare, and that a search has to reach. */
  sometimes(witness: string): void
}

/** One of `from`, the first of which is the plainest. */
export const pickOf = <T>(referee: Referee, from: readonly T[]): T =>
  from[referee.pick(from.length)]!

/** Which promise is broken, and how. */
export interface Finding {
  readonly check: string
  /** The same words for the same fault, so that many seeds with it count as one. */
  readonly cause: string
  readonly detail: string
}

/** The store catches errors of its file. So what a search finds there is kept and thrown later. */
export class Wrong extends Error {
  constructor(readonly finding: Finding) {
    super(`${finding.check}: ${finding.cause}: ${finding.detail}`)
  }
}

export const fails = (check: string, cause: string, detail = ""): never => {
  throw new Wrong({ check, cause, detail })
}

/** Run a search to its end or to the first thing that is wrong. Any other error is one of the code under test. */
export async function findingOf(work: () => void | Promise<void>): Promise<Finding | undefined> {
  try {
    await work()
    return undefined
  } catch (error) {
    if (error instanceof Wrong) return error.finding
    throw error
  }
}

/** What a search's program gives its suite. */
export interface Search<Input> {
  play(input: Input, referee: Referee): Promise<Finding | undefined>
}
