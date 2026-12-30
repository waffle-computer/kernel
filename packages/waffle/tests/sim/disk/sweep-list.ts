import { parseArgs } from "node:util"
import { type RunReport, type Subject, Verdict } from "../engine.ts"
import { AS_PROGRAM, Outcome, outcomeOf, parseSeconds, TimeLimit } from "../outcome.ts"
import { caseNames, cases, type CaseName } from "./cases.ts"
import { type DiskWith, nameOfCode } from "./defects.ts"
import { isKnown, knownAt, knownIn, turnsWithKnown } from "./known-points.ts"
import { turnsBefore, type DiskInput } from "./scenario.ts"
import { pointOf, sweptTurns, type SweptTurn } from "./sweep-points.ts"
import { runInput, showTrace, turnsOf, type TurnNote } from "./trace.ts"

/**
 * Take each directed case, and let one more thing happen at every single step of it: a crash, a failure, a change of
 * tabs or a call. It ends at the first of these that is wrong, or with `--all` at the end.
 * `disk/sweep.ts` and `rust/sweep.ts` are the programs, one for each core:
 * `bun sweep.ts [--with DEFECT,…] [--part I/N] [--seconds S] [--event NAME,…] [--all] [--packed] [--forgetful] [CASE…]`,
 * or `bun sweep.ts [--with DEFECT,…] --show CASE/TURN/EVENT/STEP` for one of them line by line. `--show CASE/TURN` is the turn without
 * an event, whose steps the sweep counts.
 * With `--packed` free blocks are used again at once, with `--forgetful` names leave memory after every commit.
 */
function optionsIn(args: readonly string[]) {
  const { values, positionals } = parseArgs({
    args: args.slice(),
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
  return { ...values, names: positionals.length > 0 ? positionals : caseNames }
}
type Options = ReturnType<typeof optionsIn>
/** Longer turns are swept up to here. */
const MOST_STEPS = 100
/** At each point, where a case harms every block. */
const HARMS_MOST = 12
/** Steps between two calls of the device also count for another program's calls. */
const CALL_EVENT = "call"

/** With a planted fault, or with other rules for blocks and names, the steps are others. */
const mayBeKnown = (options: Options): boolean =>
  options.with === undefined && !options.packed && !options.forgetful

function inputOf(name: string, options: Options): DiskInput {
  const input = cases[name as CaseName]
  if (!input) throw new Error(`No case ${name}, only: ${caseNames.join(", ")}`)
  const isForgetful = options.forgetful || input.isForgetful
  const harms = Math.min(input.harms, HARMS_MOST)
  return { ...input, isPacked: options.packed || input.isPacked, isForgetful, harms }
}
/** Shows one point, or with only `CASE/TURN` the run that counts the steps. */
function replayOf(point: string, options: Options): string {
  const planted = options.with === undefined ? [] : ["--with", options.with]
  const rules = (["packed", "forgetful"] as const).filter((rule) => options[rule])
  const flags = planted.concat(rules.map((rule) => `--${rule}`))
  return ["bun", Bun.main].concat(flags, "--show", point).join(" ")
}
const whatIsWrong = ({ verdict, violation }: RunReport): string =>
  violation ? `${violation.property}: ${violation.cause}` : verdict

/** What went wrong at which steps of one turn. */
class Findings {
  private readonly steps = new Map<string, number[]>()
  private readonly others: { readonly what: string; readonly point: string }[] = []
  points = 0
  /** Every chosen event has come at all of its steps. */
  isWhole = false
  constructor(private readonly options: Options) {}

  add(place: string, step: number, report: RunReport): void {
    this.points += 1
    const known = mayBeKnown(this.options) ? knownAt(`${place}/${step}`) : undefined
    if (known ? isKnown(known, report) : report.verdict === Verdict.PASSED) return
    const key = `${place}  ${known ? "not as it is known to be, " : ""}${whatIsWrong(report)}`
    this.steps.set(key, (this.steps.get(key) ?? []).concat(step))
  }
  /** Something that is wrong with the turn, and not at a step that the sweep has tried. */
  addOther(point: string, what: string): void {
    this.others.push({ point, what })
  }

  print(say: (line: string) => void): void {
    for (const [key, steps] of this.steps) {
      const [place] = key.split("  ")
      say(`  ${key}  at ${steps.join(" ")}`)
      say(`    line by line: ${replayOf(`${place}/${steps[0]}`, this.options)}`)
    }
    for (const { point, what } of this.others) {
      say(`  ${point}  ${what}`)
      say(`    line by line: ${replayOf(point, this.options)}`)
    }
  }
  get failed(): number {
    return Array.from(this.steps.values()).reduce((sum, steps) => sum + steps.length, 0)
  }
  get otherFaults(): number {
    return this.others.length
  }
  /** It ends here, or with `--all` at the end. */
  get isOver(): boolean {
    return this.failed + this.otherFaults > 0 && !this.options.all
  }
}

/** On one core. */
class Sweep {
  constructor(
    /** Counts the steps. A defect would end a case before its last turn. */
    private readonly healthy: Subject,
    private readonly subject: Subject,
    private readonly options: Options,
    private readonly limit: TimeLimit,
    private readonly say: (line: string) => void,
  ) {}

  /** How many steps a turn has when nothing disturbs it. A run that goes wrong says nothing about that, also when it has notes. */
  private async stepsOf(
    findings: Findings,
    place: string,
    { whole, index }: SweptTurn,
  ): Promise<TurnNote | undefined> {
    const report = await runInput(this.healthy, whole)
    const note = turnsOf(report)[turnsBefore(whole) + index]
    if (report.verdict === Verdict.PASSED && note) return note
    const what = report.verdict === Verdict.PASSED ? "the turn never ended" : whatIsWrong(report)
    findings.addOther(place, `the run that counts the steps, ${what}`)
    return undefined
  }
  /** Every step of one event, or up to the first that is wrong. True when it has come to the last one. */
  private async event(
    findings: Findings,
    place: string,
    steps: number,
    inputAt: (step: number) => DiskInput,
  ): Promise<boolean> {
    for (let step = 0; step < steps; step++) {
      if (this.limit.isOver || findings.isOver) return false
      findings.add(place, step, await runInput(this.subject, inputAt(step)))
    }
    return true
  }
  /** Known points of this turn that the sweep doesn't come to. If they were left out in silence, nobody would hear that the fault is gone. */
  private missKnown(findings: Findings, place: string, stepsOfEvent: Map<string, number>): void {
    if (!mayBeKnown(this.options)) return
    for (const point of knownIn(place)) {
      const [event = "", step] = point.split("/")
      const steps = stepsOfEvent.get(event) ?? 0
      if (!this.isChosen(event) || Number(step) < steps) continue
      findings.addOther(
        `${place}/${point}`,
        `a known point was not visited, because ${event} comes at ${steps} steps`,
      )
    }
  }
  private isChosen(event: string): boolean {
    return this.options.event?.split(",").some((part) => event.includes(part)) ?? true
  }
  private async turn(name: string, turn: SweptTurn): Promise<Findings> {
    const findings = new Findings(this.options)
    const place = `${name}/${turn.index}`
    const note = await this.stepsOf(findings, place, turn)
    if (!note) return findings
    const input = inputOf(name, this.options)
    const tried = new Map<string, number>()
    for (const event of Object.keys(turn.events).filter((event) => this.isChosen(event))) {
      const steps = Math.min(event.includes(CALL_EVENT) ? note.pauses : note.steps, MOST_STEPS)
      const inputAt = (step: number): DiskInput => pointOf(input, turn, event, step)
      if (!(await this.event(findings, `${place}/${event}`, steps, inputAt))) return findings
      tried.set(event, steps)
    }
    this.missKnown(findings, place, tried)
    findings.isWhole = true
    return findings
  }

  async show(point: string): Promise<void> {
    const [name = "", index, event, step] = point.split("/")
    const input = inputOf(name, this.options)
    const turn = sweptTurns(input)[Number(index)]!
    const report =
      event === undefined
        ? await runInput(this.healthy, turn.whole)
        : await runInput(this.subject, pointOf(input, turn, event, Number(step)))
    this.say(`== ${point}, code ${nameOfCode(this.options.with)}: ${report.verdict}`)
    showTrace(report)
  }
  /** Known points of turns that these cases don't have any more. */
  private missTurns(names: readonly string[], turns: ReadonlySet<string>): Findings {
    const findings = new Findings(this.options)
    if (!mayBeKnown(this.options)) return findings
    const gone = turnsWithKnown.filter(
      (turn) => names.includes(turn.split("/")[0]!) && !turns.has(turn),
    )
    for (const turn of gone) findings.addOther(turn, "has known points, but there is no such turn")
    return findings
  }
  async all(): Promise<Outcome> {
    const { options, limit, say } = this
    const [part = 0, parts = 1] = options.part.split("/").map(Number)
    const all = options.names.flatMap((name) =>
      sweptTurns(inputOf(name, options)).map((turn) => [name, turn] as const),
    )
    const share = all.filter((_, i) => i % parts === part)
    const spent = (): string => limit.spent.toFixed(0)
    const gone = this.missTurns(
      options.names,
      new Set(all.map(([name, { index }]) => `${name}/${index}`)),
    )
    gone.print(say)
    let [points, failed, others, done] = [0, 0, gone.otherFaults, 0]
    const isStopped = (): boolean => failed + others > 0 && !options.all
    for (const [name, turn] of share) {
      if (limit.isOver || isStopped()) break
      const findings = await this.turn(name, turn)
      points += findings.points
      failed += findings.failed
      others += findings.otherFaults
      if (findings.isWhole) done += 1
      if (options.all) say(`${spent()} s: ${name}/${turn.index}, ${findings.points} points`)
      findings.print(say)
    }
    const beside = others > 0 ? `, ${others} other faults` : ""
    const code = nameOfCode(options.with)
    say(`  ${code}: ${failed} of ${points} points fail${beside}, ${spent()} s`)
    if (done === share.length) say(`  went through all ${done} turns`)
    else say(`  ${limit.isOver ? "cut off" : "ended"} after ${done} of ${share.length} turns`)
    if (points === 0 || failed + others > 0) return Outcome.FAILED
    return outcomeOf(done === share.length, limit.seconds)
  }
}

export async function runSweep(
  diskWith: DiskWith,
  { args, clock, say } = AS_PROGRAM,
): Promise<Outcome> {
  const options = optionsIn(args)
  const limit = new TimeLimit(parseSeconds(options.seconds), clock)
  const healthy = await diskWith()
  const sweep = new Sweep(healthy, await diskWith(options.with), options, limit, say)
  if (options.show === undefined) return sweep.all()
  await sweep.show(options.show)
  return Outcome.COMPLETE
}
