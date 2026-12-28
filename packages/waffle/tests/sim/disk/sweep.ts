import { parseArgs } from "node:util"
import { prepareSubject, type RunReport } from "../engine.ts"
import { caseNames, cases, type CaseName } from "./cases.ts"
import { DiskCheck } from "./checks.ts"
import { chosenDefects } from "./defects.ts"
import { turnsBefore, type DiskInput } from "./scenario.ts"
import { diskSuite, diskSuiteWith } from "./suite.ts"
import { pointOf, sweptTurns, type SweptTurn } from "./sweep-points.ts"
import { runInput, showTrace, turnsOf, type TurnNote } from "./trace.ts"

/**
 * Take each directed case, and let one more thing happen at every single step of it: a crash, a failure, a change of
 * tabs or a call. It ends at the first of these that is wrong, or with `--all` at the end.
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

/**
 * Known to be wrong in the store, and not repaired yet. A mount can't read a block, so it shows a new file of a commit that was never
 * saved. A later mount leaves that commit out and wipes it, and its own first commit is lost. Then nothing tells of the file any more, and
 * the next new one gets the same number. Whoever repairs that takes the points out: from then on they fail here.
 */
const NUMBER_COMES_BACK: ReadonlySet<string> = new Set(
  values.with || values.packed || values.forgetful
    ? []
    : ["wipe-is-lost", "wipe-is-not-flushed", "wipe-is-forgotten"].map(
        (name) => `${name}/1/broken/4`,
      ),
)
const isNumberBack = ({ violation }: RunReport): boolean =>
  violation?.property === DiskCheck.GIVES &&
  /^\/z has number \d+, which another file had$/.test(violation.detail)

const started = performance.now()
const isOver = (): boolean => performance.now() - started > Number(values.seconds) * 1000
const code = values.with ?? "as it is"
/** Counts the steps. A defect would end a case before its last turn. */
const healthy = await prepareSubject(diskSuite)
const subject = await prepareSubject(diskSuiteWith(code, ...chosenDefects(values.with)))

function inputOf(name: string): DiskInput {
  const input = cases[name as CaseName]
  if (!input) throw new Error(`No case ${name}, only: ${caseNames.join(", ")}`)
  const isForgetful = values.forgetful || input.isForgetful
  const harms = Math.min(input.harms, HARMS_MOST)
  return { ...input, isPacked: values.packed || input.isPacked, isForgetful, harms }
}

/** How many steps a turn has when nothing disturbs it. */
async function stepsOf({ whole, index }: SweptTurn): Promise<TurnNote> {
  const steps = turnsOf(await runInput(healthy, whole))[turnsBefore(whole) + index]
  if (!steps) throw new Error(`Turn ${index} never ended`)
  return steps
}

/** What went wrong at which steps of one turn. */
class Findings {
  private readonly steps = new Map<string, number[]>()
  points = 0

  add(place: string, step: number, report: RunReport): void {
    this.points += 1
    const { verdict, violation } = report
    const isKnown = NUMBER_COMES_BACK.has(`${place}/${step}`)
    if (isKnown ? isNumberBack(report) : verdict === "passed") return
    const what = violation ? `${violation.property}: ${violation.cause}` : verdict
    const key = `${place}  ${isKnown ? "not as it is known to be, " : ""}${what}`
    this.steps.set(key, (this.steps.get(key) ?? []).concat(step))
  }

  print(): void {
    for (const [key, steps] of this.steps) {
      const [place] = key.split("  ")
      console.log(`  ${key}  at ${steps.join(" ")}`)
      console.log(`    line by line: bun ${import.meta.path} --show ${place}/${steps[0]}`)
    }
  }
  get failed(): number {
    return Array.from(this.steps.values()).reduce((sum, steps) => sum + steps.length, 0)
  }
}

/** Every step of one event, or up to the first that is wrong. */
async function sweepEvent(
  findings: Findings,
  place: string,
  steps: number,
  inputAt: (step: number) => DiskInput,
): Promise<void> {
  for (let step = 0; step < Math.min(steps, MOST_STEPS) && !isOver(); step++) {
    findings.add(place, step, await runInput(subject, inputAt(step)))
    if (findings.failed > 0 && !values.all) return
  }
}

async function sweepTurn(name: string, turn: SweptTurn): Promise<Findings> {
  const findings = new Findings()
  const { steps, pauses } = await stepsOf(turn)
  const input = inputOf(name)
  const chosen = values.event?.split(",")
  const isChosen = (event: string): boolean => chosen?.some((part) => event.includes(part)) ?? true
  for (const event of Object.keys(turn.events).filter(isChosen)) {
    const all = event.includes(CALL_EVENT) ? pauses : steps
    const place = `${name}/${turn.index}/${event}`
    await sweepEvent(findings, place, all, (step) => pointOf(input, turn, event, step))
    if (isDone(findings.failed)) break
  }
  return findings
}

async function show(point: string): Promise<void> {
  const [name = "", index, event = "", step] = point.split("/")
  const input = inputOf(name)
  const turn = sweptTurns(input)[Number(index)]!
  const report = await runInput(subject, pointOf(input, turn, event, Number(step)))
  console.log(`== ${point}, code ${code}: ${report.verdict}`)
  showTrace(report)
}

const isDone = (failed: number): boolean => isOver() || (failed > 0 && !values.all)

/** True when it has looked, and nothing was wrong. */
async function sweep(names: readonly string[]): Promise<boolean> {
  const [part = 0, parts = 1] = values.part.split("/").map(Number)
  const all = names.flatMap((name) =>
    sweptTurns(inputOf(name)).map((turn) => [name, turn] as const),
  )
  const seconds = (): string => ((performance.now() - started) / 1000).toFixed(0)
  let [points, failed] = [0, 0]
  for (const [name, turn] of all.filter((_, i) => i % parts === part)) {
    const findings = await sweepTurn(name, turn)
    points += findings.points
    failed += findings.failed
    if (values.all) console.log(`${seconds()} s: ${name}/${turn.index}, ${findings.points} points`)
    findings.print()
    if (isDone(failed)) break
  }
  console.log(`  ${code}: ${failed} of ${points} points fail, ${seconds()} s`)
  return points > 0 && failed === 0
}

if (values.show) await show(values.show)
else if (!(await sweep(positionals.length > 0 ? positionals : caseNames))) process.exitCode = 1
