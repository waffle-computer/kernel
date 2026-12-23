/** Programs that were made to do harm, each in a process of its own, because some of them never come back. */
import { join } from "node:path"
import type { Verdict } from "../../../../../lab/isolation/apart.ts"
import { HOSTILE } from "../../../../../lab/isolation/hostile-cases.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { Engine, Kernel, When } from "../runner/names.ts"
import { LAB, newLibrary, releasedPrograms } from "../runner/places.ts"
import { planned } from "../runner/plan.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const FILE = join(LAB, "isolation/hostile.ts")
const LIMIT_MS = 20_000

async function hostile(run: TestRun): Promise<void> {
  const env = {
    ...process.env,
    LAB_PROGRAMS: newLibrary()?.programs ?? (await releasedPrograms()),
    LAB_GUESTS: planned.programs(run.plan.folder, Kernel.New),
    LAB_SCRATCH: run.lifecycle.scratch,
  }
  const all = HOSTILE.map(({ name, should }, at) => ({ name, should, at }))
  for (const { name, should, at } of run.choose(shareOf(run, all)))
    await run.test(name, async () => {
      const wrong = await inProcess(at, env)
      return wrong.length > 0 ? `should be: ${should}\n${wrong.join("\n")}` : undefined
    })
}
/** Answers what it did that it should not be able to do, and what others noticed. */
async function inProcess(at: number, env: NodeJS.ProcessEnv): Promise<readonly string[]> {
  const child = Bun.spawn([process.execPath, FILE, String(at)], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  })
  const limit = setTimeout(() => child.kill("SIGKILL"), LIMIT_MS)
  const texts = [new Response(child.stdout).text(), new Response(child.stderr).text()]
  const [text, errors] = (await Promise.all(texts)) as [string, string]
  await child.exited
  clearTimeout(limit)
  const last = text.trimEnd().split("\n").at(-1)!
  if (!last.startsWith("{"))
    return [`its process ended: ${child.signalCode ?? ""} ${errors.slice(-600)}`]
  const { found, damage } = JSON.parse(last) as Verdict
  return (found === undefined ? [] : [found]).concat(damage)
}
const suite: Suite = {
  about: "Programs that were made to do harm, beside a shell that must go on",
  engines: [Engine.Bun],
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: shares(4),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  run: hostile,
}
export default suite
