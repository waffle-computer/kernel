/** Runs the cases of `tests/programs` on Linux or on one of the kernels. */
import { type Case, DASH, type ScriptCase, type TerminalCase } from "../../programs/case.ts"
import { isInRust } from "../core/files.ts"
import { ENV, HUNG, type Machine, programsOf, type Ran } from "../hosts/machine.ts"
import type { CaseTime } from "../runner/case-time.ts"
import { cPrograms, findCases, type FoundCase } from "../runner/areas.ts"
import { Engine, Kernel, When } from "../runner/names.ts"
import { machineFor } from "../runner/machines.ts"
import { siteOf } from "../runner/sites.ts"
import {
  isLargePart,
  LARGE,
  longestFor,
  MINUTE_MS,
  partOf,
  shares,
  type Suite,
  withThreads,
} from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

/** What a program left behind needs a moment to end. */
const SETTLED_MS = 5000
const LOOK_MS = 20
/** Begins a line of errors about something that a machine doesn't always let happen, such as two threads that meet. */
const UNTESTED = "not tested: "

async function programs(run: TestRun): Promise<void> {
  const mine = partOf(run, await findCases(run.plan.wanted), ({ each }) => each.isLarge)
  const chosen = run.choose(withoutChance(run, withThreads(run, mine)))
  if (chosen.length === 0) return
  const machine = await machineFor(run)
  // What threads have shared stays used as long as their system lives, and a large case may need nearly all that there is.
  const isLarge = isLargePart(run.plan.part)
  for (const some of isLarge ? chosen.map((each) => [each]) : [chosen])
    await inNewSystem(run, machine, some)
  await machine.dispose()
}
async function inNewSystem(
  run: TestRun,
  machine: Machine,
  cases: readonly FoundCase[],
): Promise<void> {
  await machine.boot()
  if (cases.some(({ each }) => each.python)) await machine.addPython()
  for (const found of cases) {
    const { name, each } = found
    const known = noteOf(run, each)
    const note = (text: string): void => run.note(`${name}: ${text}`)
    await run.test(name, (time) => check(machine, found, { known, note, time }), { known })
  }
  const wrong = await machine.audit()
  if (wrong.length > 0)
    await run.test("the kernel's tables afterwards", async () => wrong.join("\n"))
}

/** Whether this is the new kernel with its core in TypeScript. */
const isInTypeScript = ({ plan: { engine, kernel } }: TestRun): boolean =>
  engine !== Engine.Linux && kernel === Kernel.New && !isInRust()
/** Leaves out what the core in TypeScript does right only by chance, and says so. */
function withoutChance(run: TestRun, all: readonly FoundCase[]): readonly FoundCase[] {
  if (!isInTypeScript(run)) return all
  const sure = all.filter(({ each }) => each.onlyInRust === undefined)
  const left = all.length - sure.length
  if (left > 0) run.note(`${left} not run: the core in TypeScript is right there only by chance`)
  return sure
}
/** Why the kernel of this run is known to fail a case. */
function noteOf(run: TestRun, { fails }: Case): string | undefined {
  const { engine, kernel } = run.plan
  if (engine === Engine.Linux) return fails?.linux
  return isInTypeScript(run) ? (fails?.typescript ?? fails?.new) : fails?.[kernel]
}
interface Trial {
  readonly known?: string | undefined
  readonly note: (text: string) => void
  readonly time: CaseTime
}
/** Answers what is wrong. When the time of the case is over, nothing that it began goes on afterwards. */
export async function check(
  machine: Machine,
  found: FoundCase,
  trial: Trial,
): Promise<string | undefined> {
  const { time } = trial
  const problem = await wrongIn(machine, found, trial)
  if (problem === undefined || !time.isOver || time.isCut) return problem
  await machine.boot()
  time.cut()
  return problem
}
async function wrongIn(
  machine: Machine,
  { area, shell, each }: FoundCase,
  { known, note, time }: Trial,
): Promise<string | undefined> {
  // The programs of its own folder come first.
  const env = { ...each.env, PATH: `${programsOf(area)}:${each.env?.PATH ?? ENV.PATH}` }
  const own = { limitMs: longestFor(known), ...each, env }
  if (!("script" in own))
    return (await runTerminal(machine, own, time)) ?? (await leftOver(machine, time))
  const { problem, untested } = await runScript(machine, shell, own, time)
  untested.forEach(note)
  // It is not right now only because nobody saw it fail.
  const unseen = known === undefined ? undefined : untested[0]
  return problem ?? (await leftOver(machine, time)) ?? unseen
}
interface Seen {
  readonly problem: string | undefined
  readonly untested: readonly string[]
}
async function runScript(
  machine: Machine,
  shell: string,
  each: ScriptCase & { readonly limitMs: number },
  time: CaseTime,
): Promise<Seen> {
  const { script, env, input, status = 0, out, files = {}, limitMs } = each
  await machine.begin(files)
  const ran = await machine.run({
    argv: [`/usr/bin/${shell}`, "-c", script],
    env,
    input,
    limitMs: time.atMost(limitMs),
  })
  // Then the machine has begun anew.
  if (ran.status === HUNG) time.cut()
  const isRight = ran.out === out && ran.status === status
  return {
    problem: isRight ? undefined : difference(each, status, ran),
    untested: ran.err.split("\n").filter((line) => line.startsWith(UNTESTED)),
  }
}
async function runTerminal(
  machine: Machine,
  each: TerminalCase,
  time: CaseTime,
): Promise<string | undefined> {
  await machine.begin({})
  const terminal = await machine.open(each.argv ?? DASH, each.env, time.atMost(Infinity))
  try {
    await each.talk(terminal)
  } catch (error) {
    return `${String(error)}\n${await machine.describe()}`.trimEnd()
  } finally {
    await terminal.close()
  }
  return undefined
}
function difference({ script, out }: ScriptCase, status: number, ran: Ran): string {
  const parts = [`script:   ${script}`]
  if (ran.out !== out)
    parts.push(`expected: ${JSON.stringify(out)}`, `got:      ${JSON.stringify(ran.out)}`)
  if (ran.status !== status) parts.push(`expected status ${status}, got ${ran.status}`)
  if (ran.err) parts.push(`errors:   ${JSON.stringify(ran.err)}`)
  return parts.join("\n")
}
async function leftOver(machine: Machine, time: CaseTime): Promise<string | undefined> {
  const until = performance.now() + time.atMost(SETTLED_MS)
  for (;;) {
    const left = await machine.left()
    if (left.length === 0) return undefined
    if (performance.now() > until) return `left behind: ${left.join(", ")}`
    await Bun.sleep(LOOK_MS)
  }
}

const suite: Suite = {
  about: "The cases of tests/programs: scripts, C programs and terminals, with the output of Linux",
  engines: Object.values(Engine),
  kernels: Object.values(Kernel),
  parts: [LARGE].concat(shares(4)),
  limitMs: 10 * MINUTE_MS,
  when: When.Change,
  site: siteOf,
  guests: async (wanted) => cPrograms(await findCases(wanted)),
  run: programs,
}
export default suite
