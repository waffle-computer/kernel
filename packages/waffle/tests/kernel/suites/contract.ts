/** What the calls on the kernel's tables must do, and whole tables wherever a Worker ends in the middle of one. */
import { coreFile } from "../core/files.ts"
import { withStoresChecked } from "../core/store-check.ts"
import { ALL_PARTS, type Part, seesAllStores, tryPart } from "../hosts/contract.ts"
import { openCorePage } from "../runner/core-page.ts"
import { Engine, When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { MINUTE_MS, ONLY_NEW, PAGES, shareOf, shares, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const tryHere = (part: Part): ReturnType<typeof tryPart> =>
  seesAllStores(part) ? withStoresChecked(() => tryPart(part, coreFile)) : tryPart(part, coreFile)

async function contract(run: TestRun): Promise<void> {
  const chosen = run.choose(shareOf(run, ALL_PARTS))
  if (chosen.length === 0) return
  const inPage = run.plan.engine === Engine.Bun ? undefined : await openCorePage(run)
  for (const part of chosen)
    await run.test(part.name, async () => {
      const { text, bad } = await (inPage ? inPage({ part }) : tryHere(part))
      run.log(`${part.name}: ${text}`)
      return bad.join("\n")
    })
}
const suite: Suite = {
  caseNames: () => ALL_PARTS.map(({ name }) => name),
  about: "The calls on the kernel's tables, and Workers that end in them",
  engines: [Engine.Bun, ...PAGES],
  kernels: ONLY_NEW,
  parts: shares(15),
  /** The longest part takes ten minutes, in WebKit on a busy machine. Only what hangs takes three times as long. */
  limitMs: 30 * MINUTE_MS,
  makesManyMemories: true,
  when: When.Night,
  site: () => Site.Core,
  run: contract,
}
export default suite
