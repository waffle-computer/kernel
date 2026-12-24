/** What the calls on the kernel's tables must do, and whole tables wherever a Worker ends in the middle of one. */
import { coreFile } from "../core/files.ts"
import { ALL_PARTS, tryPart } from "../hosts/contract.ts"
import { buildCorePage, openCorePage } from "../runner/core-page.ts"
import { Engine, When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

async function contract(run: TestRun): Promise<void> {
  const chosen = run.choose(shareOf(run, ALL_PARTS))
  if (chosen.length === 0) return
  const inPage = run.plan.engine === Engine.Bun ? undefined : await openCorePage(run)
  for (const part of chosen)
    await run.test(part.name, async () => {
      const { text, bad } = await (inPage ? inPage({ part }) : tryPart(part, coreFile))
      run.log(`${part.name}: ${text}`)
      return bad.join("\n")
    })
}
const suite: Suite = {
  about:
    "The calls on the kernel's tables in both versions of the core, and Workers that end in them",
  engines: [Engine.Bun, ...PAGES],
  kernels: ONLY_NEW,
  parts: shares(15),
  /** A part takes four to six minutes on a busy machine. */
  limitMs: 15 * MINUTE_MS,
  when: When.Night,
  site: () => Site.Core,
  build: buildCorePage,
  run: contract,
}
export default suite
