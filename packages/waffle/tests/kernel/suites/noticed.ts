/** The words that the calls of `written` change, each with a wrong value: its answer has to say so, or `compare/look/left-out.ts` why not. */
import { CASES } from "../compare/cases.ts"
import { coreFile } from "../core/files.ts"
import { unnoticedInRust } from "../hosts/written.ts"
import { Engine, When } from "../runner/names.ts"
import { MINUTE_MS, ONLY_NEW, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

async function noticed(run: TestRun): Promise<void> {
  const all = Array.from(CASES.keys(), (name) => ({ name }))
  let tried = 0
  for (const { name } of run.choose(shareOf(run, all)))
    await run.test(name, async () => {
      const { found, count } = await unnoticedInRust(name, coreFile)
      tried += count
      return found.join("\n")
    })
  run.note(`${tried} words had a wrong value, one at a time`)
}
const suite: Suite = {
  about: "Whether a wrong word in the tables would change a written answer",
  engines: [Engine.Bun],
  kernels: ONLY_NEW,
  parts: shares(8),
  limitMs: 10 * MINUTE_MS,
  makesManyMemories: true,
  when: When.Night,
  run: noticed,
}
export default suite
