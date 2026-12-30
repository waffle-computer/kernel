import { parseArgs } from "node:util"
import type { RunReport, Subject } from "../engine.ts"
import { caseNames, cases, type CaseName } from "./cases.ts"
import { type DiskWith, nameOfCode } from "./defects.ts"
import { isKnown, knownAt } from "./known-points.ts"
import { turnsBefore, type DiskInput } from "./scenario.ts"
import { pointOf, sweptTurns, type SweptTurn } from "./sweep-points.ts"
import { runInput, showTrace, turnsOf, type TurnNote } from "./trace.ts"

/**
 * Take each directed case, and let one more thing happen at every single step of it: a crash, a failure, a change of
 * tabs or a call. It ends at the first of these that is wrong, or with `--all` at the end.
 * `disk/sweep.ts` and `rust/sweep.ts` are the programs, one for each core:
 * `bun sweep.ts [--with DEFECT,…] [--part I/N] [--seconds S] [--event NAME,…] [--all] [--packed] [--forgetful] [CASE…]`,
 * or `bun sweep.ts [--with DEFECT,…] --show CASE/TURN/EVENT/STEP` for one of them line by line.
 * With `--packed` free blocks are used again at once, with `--forgetful` names leave memory after every commit.
 */
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    with: { type: "string" },
    part: { type: "string", default: "0/1" },
    seconds: { type: "string", default: "Infinity" },
    event: { type: "string" },
    all: { type: "boolean", default: false },
    packed: { type: "boolean", default: false },
    forgetful: { type: "boolean", default: false },
    show: { type: "string" },
  },
})
/** Longer turns are swept up to here. */
const MOST_STEPS = 100
/** At each point, where a case harms every block. */
const HARMS_MOST = 12
/** Steps between two calls of the device also count for another program's calls. */
const CALL_EVENT = "call"

/** With a planted fault, or with other rules for blocks and names, the steps are others. */
const mayBeKnown = values.with === undefined && !values.packed && !values.forgetful

const started = performance.now()
const isOver = (): boolean => performance.now() - started > Number(values.seconds) * 1000
const code = nameOfCode(values.with)

function inputOf(name: string): DiskInput {
  const input = cases[name as CaseName]
  if (!input) throw new Error(`No case ${name}, only: ${caseNames.join(", ")}`)
  const isForgetful = values.forgetful || input.isForgetful
  const harms = Math.min(input.harms, HARMS_MOST)
  return { ...input, isPacked: values.packed || input.isPacked, isForgetful, harms }
}

/** What went wrong at which steps of one turn. */
class Findings {
  private readonly steps = new Map<string, number[]>()
  points = 0

  add(place: string, step: number, report: RunReport): void {
    this.points += 1
    const { verdict, violation } = report
    const known = mayBeKnown ? knownAt(`${place}/${step}`) : undefined
    if (known ? isKnown(known, report) : verdict === "passed") return
    const what = violation ? `${violation.property}: ${violation.cause}` : verdict
    const key = `${place}  ${known ? "not as it is known to be, " : ""}${what}`
    this.steps.set(key, (this.steps.get(key) ?? []).concat(step))
  }

  print(): void {
    for (const [key, steps] of this.steps) {
      const [place] = key.split("  ")
      console.log(`  ${key}  at ${steps.join(" ")}`)
      console.log(`    line by line: bun ${Bun.main} --show ${place}/${steps[0]}`)
    }
  }
  get failed(): number {
    return Array.from(this.steps.values()).reduce((sum, steps) => sum + steps.length, 0)
  }
}

const isDone = (failed: number): boolean => isOver() || (failed > 0 && !values.all)

/** On one core. */
class Sweep {
  constructor(
    /** Counts the steps. A defect would end a case before its last turn. */
    private readonly healthy: Subject,
    private readonly subject: Subject,
  ) {}

  /** How many steps a turn has when nothing disturbs it. */
  private async stepsOf({ whole, index }: SweptTurn): Promise<TurnNote> {
    const steps = turnsOf(await runInput(this.healthy, whole))[turnsBefore(whole) + index]
    if (!steps) throw new Error(`Turn ${index} never ended`)
    return steps
  }
  /** Every step of one event, or up to the first that is wrong. */
  private async event(
    findings: Findings,
    place: string,
    steps: number,
    inputAt: (step: number) => DiskInput,
  ): Promise<void> {
    for (let step = 0; step < Math.min(steps, MOST_STEPS) && !isOver(); step++) {
      findings.add(place, step, await runInput(this.subject, inputAt(step)))
      if (findings.failed > 0 && !values.all) return
    }
  }
  private async turn(name: string, turn: SweptTurn): Promise<Findings> {
    const findings = new Findings()
    const { steps, pauses } = await this.stepsOf(turn)
    const input = inputOf(name)
    const chosen = values.event?.split(",")
    const isChosen = (event: string): boolean =>
      chosen?.some((part) => event.includes(part)) ?? true
    for (const event of Object.keys(turn.events).filter(isChosen)) {
      const all = event.includes(CALL_EVENT) ? pauses : steps
      const place = `${name}/${turn.index}/${event}`
      await this.event(findings, place, all, (step) => pointOf(input, turn, event, step))
      if (isDone(findings.failed)) break
    }
    return findings
  }

  async show(point: string): Promise<void> {
    const [name = "", index, event = "", step] = point.split("/")
    const input = inputOf(name)
    const turn = sweptTurns(input)[Number(index)]!
    const report = await runInput(this.subject, pointOf(input, turn, event, Number(step)))
    console.log(`== ${point}, code ${code}: ${report.verdict}`)
    showTrace(report)
  }
  /** True when it has looked, and nothing was wrong. */
  async all(names: readonly string[]): Promise<boolean> {
    const [part = 0, parts = 1] = values.part.split("/").map(Number)
    const all = names.flatMap((name) =>
      sweptTurns(inputOf(name)).map((turn) => [name, turn] as const),
    )
    const seconds = (): string => ((performance.now() - started) / 1000).toFixed(0)
    let [points, failed] = [0, 0]
    for (const [name, turn] of all.filter((_, i) => i % parts === part)) {
      const findings = await this.turn(name, turn)
      points += findings.points
      failed += findings.failed
      if (values.all)
        console.log(`${seconds()} s: ${name}/${turn.index}, ${findings.points} points`)
      findings.print()
      if (isDone(failed)) break
    }
    console.log(`  ${code}: ${failed} of ${points} points fail, ${seconds()} s`)
    return points > 0 && failed === 0
  }
}

export async function runSweep(diskWith: DiskWith): Promise<void> {
  const sweep = new Sweep(await diskWith(), await diskWith(values.with))
  if (values.show) return sweep.show(values.show)
  if (!(await sweep.all(positionals.length > 0 ? positionals : caseNames))) process.exitCode = 1
}
