/** Runs the cases of `tests/programs` on Linux or on one of the kernels. */
import { DASH, type ScriptCase, type TerminalCase } from "../../programs/case.ts"
import { ENV, HUNG, type Machine, programsOf, type Ran } from "../hosts/machine.ts"
import type { CaseTime } from "../runner/case-time.ts"
import { cPrograms, findCases, type FoundCase } from "../runner/areas.ts"
import { Engine, Kernel, When } from "../runner/names.ts"
import { machineFor } from "../runner/machines.ts"
import { siteOf } from "../runner/sites.ts"
import {
  LARGE,
  longestFor,
  MINUTE_MS,
  shareOf,
  shares,
  type Suite,
  withThreads,
} from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

/** What a program left behind needs a moment to end. */
const SETTLED_MS = 5000
const LOOK_MS = 20

async function programs(run: TestRun): Promise<void> {
  const chosen = run.choose(withThreads(run, partOf(run, await findCases(run.plan.wanted))))
  if (chosen.length === 0) return
  const machine = await machineFor(run)
  await machine.boot()
  if (chosen.some(({ each }) => each.python)) await machine.addPython()
  for (const found of chosen) {
    const { name, each } = found
    const known = each.fails?.[run.plan.engine === Engine.Linux ? Engine.Linux : run.plan.kernel]
    await run.test(name, (time) => check(machine, found, longestFor(known), time), { known })
  }
  const wrong = await machine.audit()
  if (wrong.length > 0)
    await run.test("the kernel's tables afterwards", async () => wrong.join("\n"))
  await machine.dispose()
}

function partOf(run: TestRun, all: readonly FoundCase[]): FoundCase[] {
  const isLarge = run.plan.part === LARGE
  const some = all.filter(({ each }) => (each.isLarge ?? false) === isLarge)
  return isLarge ? some : shareOf(run, some)
}
/** When the time of the case is over, nothing that it began goes on afterwards. */
export async function check(
  machine: Machine,
  { area, shell, each }: FoundCase,
  limitMs: number,
  time: CaseTime,
): Promise<string | undefined> {
  // The programs of its own folder come first.
  const env = { ...each.env, PATH: `${programsOf(area)}:${each.env?.PATH ?? ENV.PATH}` }
  const own = { limitMs, ...each, env }
  const problem =
    ("script" in own
      ? await runScript(machine, shell, own, time)
      : await runTerminal(machine, own, time)) ?? (await leftOver(machine, time))
  if (problem === undefined || !time.isOver || time.isCut) return problem
  await machine.boot()
  time.cut()
  return problem
}
async function runScript(
  machine: Machine,
  shell: string,
  each: ScriptCase & { readonly limitMs: number },
  time: CaseTime,
): Promise<string | undefined> {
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
  return ran.out === out && ran.status === status ? undefined : difference(each, status, ran)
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
