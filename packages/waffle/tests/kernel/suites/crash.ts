/** The whole browser ends while programs write and sync. Every record that a program was told is saved must be there afterwards. */
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"

const DISK = { volume: "crash", checkpointAt: 3 << 20 }
const WAYS: Readonly<Record<string, BootOptions>> = {
  one: { ...DISK, host: { spread: "none" } },
  park: { ...DISK, workers: 24, warm: 6, wait: "park", host: { spread: "none" } } as BootOptions,
}
const ROUNDS = 8
const ROUND_LIMIT_MS = 60_000
const PROGRAMS = 3
const TREE =
  "mkdir -p /tree; i=0; while [ $i -lt 20 ]; do echo $i >/tree/$i; i=$((i+1)); done; sync"
/** Three programs write numbered records of 4 KiB and sync after each, and another one changes names all the time. */
const WRITE =
  "for p in a b c; do files record rec$p 100000 >said$p & done; while :; do cp -r /tree t; rm -r t; done"

async function crash(run: TestRun): Promise<void> {
  const { part } = run.plan
  const chosen = run.choose(
    Array.from({ length: ROUNDS }, (_, i) => ({
      name: `${part}: the browser is killed, round ${i + 1}`,
    })),
  )
  if (chosen.length === 0) return
  const way = WAYS[part]!
  const page = await KernelPage.open(run)
  await page.boot(way)
  await page.sh(TREE)
  for (const { name } of chosen) await page.test(name, () => round(page, way), ROUND_LIMIT_MS)
}
const numbersOf = (text: string): number[] => text.trim().split("\n").map(Number)

async function round(page: KernelPage, way: BootOptions): Promise<string | undefined> {
  await page.call("begin", WRITE)
  await Bun.sleep(400 + Math.random() * 800)
  // What the programs had been told by then.
  const promised = numbersOf((await page.sh("for p in a b c; do files said said$p; done")).out)
  await page.tab.crash()
  await page.boot(way)
  const { out } = await page.sh("for p in a b c; do files verify rec$p; done")
  const kept = numbersOf(out)
  await page.sh("rm -rf /work/*; sync")
  const isKept = kept.length === PROGRAMS && kept.every((count, i) => count >= promised[i]!)
  return isKept
    ? undefined
    : `promised ${promised.join(", ")}, and there are ${JSON.stringify(out)}`
}
const suite: Suite = {
  about: "The whole browser is killed while programs write, and what was saved is still there",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  run: crash,
}
export default suite
