import { parseArgs } from "node:util"
import { ACCEPTED } from "./accepted.ts"
import { HISTORIES } from "./histories.ts"
import { JUDGE_ARGUMENT, judgeAll, serveJudge } from "./judges.ts"
import { Sweep } from "./sweep.ts"
import { acceptedFor, SweepVerdict, type Case, type CaseResult } from "./verdicts.ts"

const USAGE = `Usage: bun run sim:sweep [options]

  --history NAME  sweep only this history. Can be given more than once
  --call TEXT     only calls whose name contains this, such as "driver sync"
  --once          each wrong answer to each kind of call only the first time it can be given
  --sample N      only N of them, spread evenly over all
  --jobs N        share the wrong answers between N processes (default 4)
  --verbose       list every wrong answer, and not only those that no check found`

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    history: { type: "string", multiple: true },
    call: { type: "string", default: "" },
    once: { type: "boolean", default: false },
    sample: { type: "string" },
    jobs: { type: "string", default: "4" },
    verbose: { type: "boolean", default: false },
    help: { type: "boolean" },
  },
})

type Judged = Case & CaseResult

interface Judgement {
  readonly judged: readonly Judged[]
  /** Histories that fail without a wrong answer. */
  readonly broken: readonly string[]
}

const sweep = new Sweep()

/** Every wrong answer that was asked for. */
async function listCases(): Promise<{ cases: readonly Case[]; broken: readonly string[] }> {
  const cases: Case[] = []
  const broken: string[] = []
  for (const history of HISTORIES) {
    if (values.history && !values.history.includes(history.name)) continue
    const { cases: all, failed } = await sweep.casesOf(history)
    if (failed) broken.push(`${history.name}: ${failed}`)
    for (const each of all) if (each.call.includes(values.call)) cases.push(each)
  }
  return { cases: sampleOf(values.once ? firstOfEach(cases) : cases), broken }
}

function firstOfEach(cases: readonly Case[]): readonly Case[] {
  const first = new Map<string, Case>()
  for (const each of cases) first.getOrInsert(`${each.call}, ${each.wrong}`, each)
  return Array.from(first.values())
}

function sampleOf<T>(cases: readonly T[]): readonly T[] {
  const count = values.sample === undefined ? cases.length : Number(values.sample)
  if (count >= cases.length) return cases
  return Array.from({ length: count }, (_, at) => cases[Math.floor((at * cases.length) / count)]!)
}

async function sweepAll(jobs: number): Promise<Judgement> {
  const { cases, broken } = await listCases()
  const results = await judgeAll(import.meta.path, cases, jobs)
  return { judged: cases.map((each, index) => ({ ...each, ...results[index]! })), broken }
}

function countBy(judged: readonly Judged[], key: (each: Judged) => string): string {
  const counts = new Map<string, number>()
  for (const each of judged) counts.set(key(each), (counts.get(key(each)) ?? 0) + 1)
  const sorted = Array.from(counts).toSorted(([, a], [, b]) => b - a)
  return sorted.map(([name, count]) => `  ${count} ${name}`).join("\n")
}

function nameOf({ history, plan, call, wrong }: Judged): string {
  return `${history}, mount ${plan.life + 1}, call ${plan.call}: ${call}, ${wrong}`
}

/** An entry nothing needs would hide the next wrong answer that no check finds. */
function unusedEntries(judged: readonly Judged[]): readonly string[] {
  const used = new Set(
    judged.filter(({ verdict }) => verdict === SweepVerdict.ACCEPTED).map(acceptedFor),
  )
  return ACCEPTED.filter((entry) => !used.has(entry)).map(({ why }) => why)
}

function report({ judged, broken }: Judgement): boolean {
  const having = (verdict: SweepVerdict) => judged.filter((each) => each.verdict === verdict)
  const caught = having(SweepVerdict.CAUGHT)
  const accepted = having(SweepVerdict.ACCEPTED)
  const right = having(SweepVerdict.RIGHT)
  const incomplete = having(SweepVerdict.INCOMPLETE)
  const outOfCalls = having(SweepVerdict.OUT_OF_CALLS)
  const bad = having(SweepVerdict.MISSED).concat(incomplete, outOfCalls)
  console.log(`${judged.length - right.length} wrong answers, ${caught.length} caught:`)
  console.log(countBy(caught, ({ by }) => by!))
  console.log(`${accepted.length} accepted:`)
  console.log(countBy(accepted, ({ by }) => by!))
  console.log(`${incomplete.length} without a verdict`)
  console.log(`${outOfCalls.length} ran out of calls`)
  console.log(`${right.length} more turned out to be right`)
  const { history, call, once, sample } = values
  const isWhole = history === undefined && call === "" && !once && sample === undefined
  const unused = isWhole ? unusedEntries(judged) : []
  for (const each of values.verbose ? judged : bad) {
    console.log(`  ${each.verdict.toUpperCase()}: ${nameOf(each)}${each.by ? ` (${each.by})` : ""}`)
  }
  for (const why of unused) console.log(`  UNUSED: ${why}`)
  for (const what of broken) console.log(`  BROKEN: ${what}`)
  return bad.length + unused.length + broken.length === 0
}

const jobs = Number(values.jobs)
if (positionals[0] === JUDGE_ARGUMENT) {
  serveJudge((tried) => sweep.judge(tried))
} else if (values.help || !Number.isInteger(jobs) || jobs < 1) {
  console.log(USAGE)
  process.exitCode = values.help ? 0 : 1
} else if (!report(await sweepAll(jobs))) {
  process.exitCode = 1
}
