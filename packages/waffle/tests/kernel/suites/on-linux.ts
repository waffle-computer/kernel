/** The written answers of the cases in `compare/`, against what this computer's Linux does with the same calls. */
import { mkdir } from "node:fs/promises"
import { notAsWritten, readAnswers } from "../compare/answers.ts"
import { CASES } from "../compare/cases.ts"
import { aboutLinux } from "../compare/linux/about.ts"
import { runOnLinux } from "../compare/linux/check.ts"
import { buildCaller, callerIn } from "../compare/linux/sandbox.ts"
import { Engine, When } from "../runner/names.ts"
import { planned } from "../runner/plan.ts"
import { MINUTE_MS, ONLY_NEW, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

async function onLinux(run: TestRun): Promise<void> {
  const all = Array.from(CASES, ([name, tried]) => ({ name, tried }))
  const chosen = run.choose(shareOf(run, all))
  if (chosen.length === 0) return
  const answers = await readAnswers()
  const folder = planned.linux(run.plan.folder)
  let left = 0
  for (const { name, tried } of chosen)
    await run.test(name, async () => {
      const there = await runOnLinux(tried, callerIn(folder), folder)
      if ("cannot" in there) left++
      const { lines, linux } = answers.get(name) ?? { lines: [], linux: [] }
      const { lines: now, bad } = aboutLinux(tried, lines, there)
      return (bad.length > 0 ? bad : notAsWritten(linux, now)).join("\n")
    })
  run.note(`${left} of ${chosen.length} do what only Waffle can, so nothing was checked`)
}
const suite: Suite = {
  caseNames: () => CASES.keys(),
  about: "The written answers of `written`, checked on this computer's Linux",
  engines: [Engine.Linux],
  kernels: ONLY_NEW,
  parts: shares(4),
  limitMs: 10 * MINUTE_MS,
  when: When.Night,
  build: async (folder) => {
    const out = planned.linux(folder)
    await mkdir(out, { recursive: true })
    await buildCaller(out)
  },
  run: onLinux,
}
export default suite
