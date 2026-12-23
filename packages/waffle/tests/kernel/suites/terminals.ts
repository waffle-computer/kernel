/** What a person does at a shell, and what programs do with terminals, events, pipes, locks and sockets. */
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const WAYS: Readonly<Record<string, BootOptions>> = {
  usual: { workers: 4 },
  /** Each program has a Worker, which stops while the program waits. The largest case has 14 programs at once. */
  own: { workers: 20, wait: "park" } as BootOptions,
}
const LIMIT_MS = 40_000
const ADDED = "file many net outside term wait watch writers writers-threaded kilo more".split(" ")

async function terminals(run: TestRun): Promise<void> {
  const { part } = run.plan
  const { CASES } = await import("../../../../../lab/terminals/cases.ts")
  const all = Object.keys(CASES).map((key) => ({ name: `${part}: ${key}`, key }))
  const chosen = run.choose(all)
  if (chosen.length === 0) return
  const page = await KernelPage.open(run)
  await page.boot(WAYS[part])
  for (const { name, key } of chosen)
    await page.test(name, () => page.call("terminalCase", key), LIMIT_MS)
  const wrong = await page.call<readonly string[]>("audits")
  if (wrong.length > 0)
    await run.test(`${part}: the kernel's tables afterwards`, async () => wrong.join("\n"))
}
const suite: Suite = {
  about: "Terminals, events, pipes, locks and sockets, and a person at a shell",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL, ...ADDED),
  run: terminals,
}
export default suite
