/** The older C test programs, in Bun and in pages. See `main-c-programs.ts` for where they are. */
import type { Machine, Ran } from "../hosts/machine.ts"
import { knownFor, unsteadyFor } from "./c-programs-known.ts"
import { machineFor } from "../runner/machines.ts"
import { type MainProgram, mainPrograms } from "../runner/main-c-programs.ts"
import { Engine, Kernel, When } from "../runner/names.ts"
import { siteOf } from "../runner/sites.ts"
import {
  longestFor,
  PAGES,
  MINUTE_MS,
  shareOf,
  shares,
  type Suite,
  withThreads,
} from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

async function cPrograms(run: TestRun): Promise<void> {
  const all = withThreads(run, shareOf(run, await mainPrograms()))
  const chosen = run.choose(all.filter(({ name }) => isSteady(run, name)))
  if (chosen.length === 0) return
  const machine = await machineFor(run)
  await machine.boot()
  for (const each of chosen) {
    const known = knownFor(run.plan, each.name)
    await run.test(each.name, () => check(machine, each, longestFor(known)), { known })
  }
  await machine.dispose()
}
function isSteady(run: TestRun, name: string): boolean {
  const why = unsteadyFor(run.plan, name)
  if (why) run.note(`${name} not run: ${why}`)
  return why === undefined
}
async function check(
  machine: Machine,
  program: MainProgram,
  limitMs: number,
): Promise<string | undefined> {
  const { guest, argv, env, cwd, asRoot, expected, match, status } = program
  await machine.begin({})
  const command = [`/usr/bin/${guest.name}`].concat(argv)
  const ran = await machine.run({ argv: command, env, cwd, asRoot, limitMs })
  const wanted = expected === undefined ? undefined : await Bun.file(expected).text()
  const isRight =
    ran.status === status &&
    (wanted === undefined || ran.out === wanted) &&
    (match === undefined || ran.out.includes(match))
  return isRight ? undefined : difference(ran, status, wanted ?? match)
}
/** The first line that is not as it should be. */
function difference({ out, err, status }: Ran, wantedStatus: number, wanted = ""): string {
  const got = out.split("\n")
  const lines = wanted.split("\n")
  const at = lines.findIndex((line, i) => line !== got[i])
  const parts = [`status ${status}, expected ${wantedStatus}`]
  if (at >= 0)
    parts.push(
      `line ${at + 1} of ${lines.length}`,
      `expected: ${JSON.stringify(lines[at])}`,
      `got:      ${JSON.stringify(got[at] ?? "")}`,
    )
  if (err) parts.push(`errors:   ${JSON.stringify(err.slice(0, 600))}`)
  return parts.join("\n")
}
const suite: Suite = {
  about: "The older C test programs for the C library, POSIX and threads",
  engines: [Engine.Bun, ...PAGES],
  kernels: Object.values(Kernel),
  parts: shares(4),
  limitMs: 10 * MINUTE_MS,
  when: When.Change,
  site: siteOf,
  guests: async (wanted) =>
    (await mainPrograms())
      .filter(({ name }) => wanted.length === 0 || wanted.some((word) => name.includes(word)))
      .map(({ guest }) => guest),
  run: cPrograms,
}
export default suite
