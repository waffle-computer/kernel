/** What the calls on the kernel's tables must do, and whole tables wherever a Worker ends in the middle of one. */
import { PARTS, type PartResult, runPart } from "../../../../../lab/combined/core/parts.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import { Engine, When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const SHARES = 4

async function contract(run: TestRun): Promise<void> {
  const { engine, part } = run.plan
  const share = Number(part.split("/")[0]) - 1
  const mine = PARTS.filter((_, at) => at % SHARES === share)
  const chosen = run.choose(mine.map((name) => ({ name })))
  if (chosen.length === 0) return
  const page = engine === Engine.Bun ? undefined : await KernelPage.open(run)
  for (const { name } of chosen)
    await run.test(name, async () => {
      const { text, bad } = page ? await page.call<PartResult>("contract", name) : runPart(name)
      run.log(`${name}: ${text}`)
      return bad.join("\n")
    })
}
const suite: Suite = {
  about: "The calls on the kernel's tables, and Workers that end in the middle of one",
  engines: [Engine.Bun, ...BROWSERS],
  kernels: ONLY_NEW,
  parts: shares(SHARES),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  run: contract,
}
export default suite
