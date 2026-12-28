import { SeededDecisions, runCase, type RunReport, type Subject } from "../engine.ts"
import { HARMED_BYTE } from "./harm.ts"
import type { DiskDefect } from "./mutants.ts"
import type { DiskInput } from "./scenario.ts"

const SEED = 0n
const WORD = Int32Array.BYTES_PER_ELEMENT

/** Run one input that somebody wrote. Whatever it leaves open is drawn the same way every time. */
export function runInput(subject: Subject, input: DiskInput): Promise<RunReport> {
  return runCase(subject, { seed: SEED, input, decisions: new SeededDecisions(SEED) })
}
/** The same, but which byte of a block is harmed is not drawn when the defect says it. */
export function runDefect(
  subject: Subject,
  input: DiskInput,
  { harmedWord }: DiskDefect,
): Promise<RunReport> {
  if (harmedWord === undefined) return runInput(subject, input)
  const drawn = new SeededDecisions(SEED)
  const pick = (stream: string, options: number): number =>
    stream === HARMED_BYTE ? (harmedWord * WORD) % options : drawn.pick(stream, options)
  return runCase(subject, { seed: SEED, input, decisions: { pick } })
}

interface TraceLine {
  readonly detail?: string
  readonly notes?: readonly unknown[]
}
const parsed = (lines: readonly string[]): TraceLine[] =>
  lines.map((line) => JSON.parse(line) as TraceLine)

/** What a tab notes at the end of each turn. */
export interface TurnNote {
  /** Calls of the device with its mount, and how often others could go on. */
  readonly steps: number
  readonly pauses: number
  /** Writes since the mount, and root records with it. */
  readonly writes: number
  readonly roots: number
  /** So many of its planned stops and faults have not come, and the write that a power cut was to pick was not there. */
  readonly missed: number
}
const isTurnNote = (note: unknown): note is TurnNote =>
  typeof note === "object" && note !== null && "steps" in note
export const turnsOf = (report: RunReport): readonly TurnNote[] =>
  notesOf(report).filter(isTurnNote)

/** Everything a run has noted, in order. */
export function notesOf({ lines }: RunReport): readonly unknown[] {
  return parsed(lines).flatMap(({ notes }) => notes ?? [])
}

/** What happened, line by line. */
export function showTrace({ lines, violation }: RunReport): void {
  for (const { detail, notes } of parsed(lines)) {
    if (!notes) continue
    const said = notes.map((note) => (typeof note === "string" ? note : JSON.stringify(note)))
    console.log(`${detail}\n  ${said.join("\n  ")}`)
  }
  if (violation) console.log(`${violation.property}: ${violation.cause}\n${violation.detail}`)
}
