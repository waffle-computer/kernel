/** Runs the cases of `tests/programs` on Linux or on one of the kernels. */
import { DASH, type ScriptCase, type TerminalCase } from "../../programs/case.ts"
import { Core, coreNamed } from "../core/builds.ts"
import { ENV, type Machine, programsOf, type Ran } from "../hosts/machine.ts"
import { cPrograms, findCases, type FoundCase } from "../runner/areas.ts"
import { Engine, Kernel, When } from "../runner/names.ts"
import { machineFor } from "../runner/machines.ts"
import { siteOf } from "../runner/sites.ts"
import { longestFor, MINUTE_MS, shareOf, shares, type Suite, withThreads } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

/** What a program left behind needs a moment to end. */
const SETTLED_MS = 5000
const LOOK_MS = 20
/** Begins a line of errors about something that a machine doesn't always let happen, such as two threads that meet. */
const UNTESTED = "not tested: "

async function programs(run: TestRun): Promise<void> {
  const chosen = run.choose(withThreads(run, shareOf(run, await findCases(run.plan.wanted))))
  if (chosen.length === 0) return
  const machine = await machineFor(run)
  await machine.boot()
  if (chosen.some(({ each }) => each.python)) await machine.addPython()
  for (const found of chosen) {
    const { name } = found
    const known = knownOf(run, found)
    const note = (text: string): void => run.note(`${name}: ${text}`)
    await run.test(name, () => check(machine, found, known, note), { known })
  }
  const wrong = await machine.audit()
  if (wrong.length > 0)
    await run.test("the kernel's tables afterwards", async () => wrong.join("\n"))
  await machine.dispose()
}

/** Why this case fails here, when that is known. */
function knownOf({ plan }: TestRun, { each: { fails } }: FoundCase): string | undefined {
  if (plan.engine === Engine.Linux) return fails?.linux
  const isInTypeScript = coreNamed(process.env.LAB_CORE) === Core.TYPESCRIPT
  const isOnlyThere = plan.kernel === Kernel.New && isInTypeScript
  return fails?.[plan.kernel] ?? (isOnlyThere ? fails?.typescript : undefined)
}

async function check(
  machine: Machine,
  { area, shell, each }: FoundCase,
  known: string | undefined,
  note: (text: string) => void,
): Promise<string | undefined> {
  // The programs of its own folder come first.
  const env = { ...each.env, PATH: `${programsOf(area)}:${each.env?.PATH ?? ENV.PATH}` }
  const own = { limitMs: longestFor(known), ...each, env }
  if (!("script" in own)) return (await runTerminal(machine, own)) ?? (await leftOver(machine))
  const { problem, untested } = await runScript(machine, shell, own)
  untested.forEach(note)
  // It is not right now only because nobody saw it fail.
  const unseen = known === undefined ? undefined : untested[0]
  return problem ?? (await leftOver(machine)) ?? unseen
}
interface Seen {
  readonly problem: string | undefined
  readonly untested: readonly string[]
}
async function runScript(
  machine: Machine,
  shell: string,
  each: ScriptCase & { readonly limitMs: number },
): Promise<Seen> {
  const { script, env, input, status = 0, out, files = {}, limitMs } = each
  await machine.begin(files)
  const ran = await machine.run({ argv: [`/usr/bin/${shell}`, "-c", script], env, input, limitMs })
  const isRight = ran.out === out && ran.status === status
  return {
    problem: isRight ? undefined : difference(each, status, ran),
    untested: ran.err.split("\n").filter((line) => line.startsWith(UNTESTED)),
  }
}
async function runTerminal(machine: Machine, each: TerminalCase): Promise<string | undefined> {
  await machine.begin({})
  const terminal = await machine.open(each.argv ?? DASH, each.env)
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
async function leftOver(machine: Machine): Promise<string | undefined> {
  const until = performance.now() + SETTLED_MS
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
  parts: shares(4),
  limitMs: 10 * MINUTE_MS,
  when: When.Change,
  site: siteOf,
  guests: async (wanted) => cPrograms(await findCases(wanted)),
  run: programs,
}
export default suite
