import { canonical } from "./canonical.ts"
import { ReplayDivergence, type RecordedPick } from "./decisions.ts"
import type { Tick } from "./events.ts"
import type { Coverage, Violation } from "./properties.ts"

const TRACE_FORMAT = 1

export const Verdict = {
  PASSED: "passed",
  FAILED: "failed",
  /** The event limit ran out, so the run proves nothing either way. */
  INCOMPLETE: "incomplete",
} as const
export type Verdict = (typeof Verdict)[keyof typeof Verdict]

/** What a run is of. Together with the code, this decides every byte that follows. */
export interface TraceSubject {
  readonly suite: string
  readonly seed: string
  readonly mutant: string | undefined
  /** The suite's input, as plain data. */
  readonly input: unknown
  readonly build: string
}

export interface TraceEvent {
  readonly id: number
  readonly cause: number
  readonly at: Tick
  readonly on: string
  readonly kind: string
  readonly queue: string
  readonly detail?: unknown
  /** The events that could have run instead, when there was a choice. */
  readonly ready?: readonly number[]
  readonly picks?: readonly RecordedPick[]
  /** Facts the scenario noted during the event. */
  readonly notes?: readonly unknown[]
}

/** What one of several threads did. */
export interface ThreadEvent {
  readonly actor: number
  /** Accesses that all of them had made by then, and those of this one. */
  readonly step: number
  readonly own?: number
  /** The kind of an access or a note. */
  readonly what: string
  /** The word that was read or written. */
  readonly word?: string
  /** What was found or left there, or the numbers of a note. */
  readonly value: number | readonly number[]
}

export interface TraceEnd {
  readonly end: Verdict
  /** With several threads, these are accesses, and `at` counts milliseconds. */
  readonly events: number
  readonly at: Tick
  /** Hash over every access of several threads. */
  readonly accesses?: string
  readonly violation?: Violation
  readonly coverage: Coverage
}

/** Collects a run's trace, and checks it line by line against `expected` when replaying one. */
export class TraceWriter {
  readonly lines: string[] = []
  private readonly hasher = new Bun.CryptoHasher("sha256")

  constructor(private readonly expected?: readonly string[]) {}

  /** Another build may give the same run, but then the trace says nothing about this one. */
  begin(subject: TraceSubject): void {
    this.check(canonical({ format: TRACE_FORMAT, ...subject }))
  }

  event(event: TraceEvent | ThreadEvent): void {
    this.check(canonical(event))
  }

  end(end: TraceEnd): void {
    this.check(canonical(end))
    const missing = (this.expected?.length ?? 0) - this.lines.length
    if (missing > 0) throw new ReplayDivergence(`The run ended ${missing} trace lines early`)
  }

  hash(): string {
    return this.hasher.copy().digest("hex")
  }

  private check(line: string): void {
    const recorded = this.expected?.[this.lines.length]
    if (this.expected && recorded !== line) {
      const at = this.lines.length + 1
      throw new ReplayDivergence(
        `Line ${at} was ${recorded ?? "absent"}, but the replay gave ${line}`,
      )
    }
    this.append(line)
  }

  private append(line: string): void {
    this.lines.push(line)
    this.hasher.update(line).update("\n")
  }
}

/**
 * Enough lines around the first difference to find its cause without another run. Those after it may never come
 * again, and dozens in a row can be of threads that only look at the time.
 */
const [LINES_BEFORE, LINES_AFTER] = [40, 100] as const

export interface TracedRun {
  readonly hash: string
  readonly lines: readonly string[]
}

/** Where two runs of the same seed part, what led to it and what came of it, for a person to read. */
export function describeDifference(here: TracedRun, elsewhere: TracedRun): string {
  const longer = here.lines.length > elsewhere.lines.length ? here : elsewhere
  const at = longer.lines.findIndex((_, line) => here.lines[line] !== elsewhere.lines[line])
  if (at < 0) return `The traces are the same, with the hashes ${here.hash} and ${elsewhere.hash}`
  const end = at + 1 + LINES_AFTER
  return [`line ${at + 1} is the first that differs`, "the same in both, before it:"]
    .concat(
      here.lines.slice(Math.max(0, at - LINES_BEFORE), at),
      `here, hash ${here.hash}, ${here.lines.length} lines:`,
      here.lines.slice(at, end),
      `how it ended here: ${here.lines.at(-1)}`,
      `elsewhere, hash ${elsewhere.hash}, ${elsewhere.lines.length} lines:`,
      elsewhere.lines.slice(at, end),
      `how it ended elsewhere: ${elsewhere.lines.at(-1)}`,
    )
    .join("\n")
}

/** A trace read back from its file. */
export interface RecordedTrace {
  readonly subject: TraceSubject
  readonly picks: readonly RecordedPick[]
  readonly lines: readonly string[]
  readonly verdict: Verdict
}

export function formatTrace(lines: readonly string[]): string {
  return `${lines.join("\n")}\n`
}

export function parseTrace(text: string): RecordedTrace {
  const lines = text.trimEnd().split("\n")
  const [header, ...records] = lines.map((line) => JSON.parse(line) as unknown)
  const { format, ...subject } = header as TraceSubject & { format: number }
  if (format !== TRACE_FORMAT) throw new Error(`Unknown trace format: ${format}`)
  const end = records.at(-1) as Partial<TraceEnd> | undefined
  if (!end?.end) throw new Error("The trace has no end")
  const events = records.slice(0, -1) as readonly TraceEvent[]
  return { subject, picks: events.flatMap(({ picks }) => picks ?? []), lines, verdict: end.end }
}
