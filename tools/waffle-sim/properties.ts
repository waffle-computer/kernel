import { withoutStack } from "./errors.ts"

/** Checks every world makes by itself. */
export const WorldProperty = {
  /** Nothing ran outside the scheduler's events. */
  NO_HOST_ESCAPE: "world.no-host-escape",
  /** No actor threw, logged an error, or left a rejection unhandled when its event ended. */
  NO_UNHANDLED_ERROR: "world.no-unhandled-error",
  /** Whatever the scenario waits for can still happen. */
  PROGRESS: "world.progress",
} as const

export interface Violation {
  readonly property: string
  /** What went wrong, in words that stay the same for one defect whatever the schedule. */
  readonly cause: string
  /** The specifics of this run. */
  readonly detail: string
}

/** What the trace of several threads says of a failure has to be the same when it is replayed. The report has all of it. */
export const forTrace = (violation: Violation | undefined): Violation | undefined =>
  violation && { ...violation, detail: withoutStack(violation.detail) }

export function sameFailure(a: Violation | undefined, b: Violation | undefined): boolean {
  return a !== undefined && a.property === b?.property && a.cause === b.cause
}

/** How often each property was checked or seen. */
export type Counts = Readonly<Record<string, number>>

/** What one run checked and saw. */
export interface Coverage {
  /** Safety checks that ran and held. */
  readonly always: Counts
  /** Rare states that were reached. */
  readonly sometimes: Counts
}

function increment(counts: Map<string, number>, name: string): void {
  counts.set(name, (counts.get(name) ?? 0) + 1)
}

function sorted(counts: ReadonlyMap<string, number>): Counts {
  return Object.fromEntries(Array.from(counts).toSorted(([a], [b]) => (a < b ? -1 : 1)))
}

export class PropertyLedger {
  /** The first violation. What follows it may only be its consequence. */
  violation: Violation | undefined
  private readonly held = new Map<string, number>()
  private readonly seen = new Map<string, number>()

  /** Record a safety check. */
  always(property: string, holds: boolean, cause: string, detail = ""): void {
    if (holds) increment(this.held, property)
    else this.violation ??= { property, cause, detail }
  }

  /** Record that a rare state was reached. */
  sometimes(property: string): void {
    increment(this.seen, property)
  }

  coverage(): Coverage {
    return { always: sorted(this.held), sometimes: sorted(this.seen) }
  }
}
