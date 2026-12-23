/** Files that the page brings only when a program asks for them, mounted volumes, and Workers that end meanwhile. */
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { BROWSERS, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun, Work } from "../runner/test-run.ts"

const STAGES = { host: { spread: "stages" } }
const WAYS: Readonly<Record<string, BootOptions>> = {
  usual: {},
  opfs: { volume: "late" },
  stages: { ...STAGES, workers: 4, warm: 4, volume: "late" },
  /** A cache of 2 MB, so that pages come and go all the time. */
  tight: { ...STAGES, workers: 4, warm: 4, volume: "late", pages: 512, rows: 1024 },
  /** Each program has a Worker, which stops while the program waits. */
  park: { ...STAGES, workers: 24, warm: 8, wait: "park", volume: "late" } as BootOptions,
}
/** Workers that rest are kept, so that there is something to end. */
const MANY = { workers: 5, warm: 5, ...STAGES }
const STORM_SECONDS = 8
const LIMIT_MS = 60_000

interface Checked {
  readonly bad: readonly (readonly [name: string, wrong: readonly string[]])[]
}
interface LateCase {
  readonly name: string
  readonly work: (page: KernelPage) => ReturnType<Work>
}
/** One of the cases that the page has, by its name. */
const inPage = (part: string, op: "cases" | "volumes", key: string): LateCase => ({
  name: `${part}: ${op}: ${key}`,
  async work(page) {
    const { bad } = await page.call<Checked>(op, key)
    return bad.find(([name]) => name === key)?.[1].join("\n")
  },
})

async function late(run: TestRun): Promise<void> {
  const { part } = run.plan
  const way = WAYS[part]!
  const [{ CASES, FROM_FILE }, { VOLUME_CASES }] = await Promise.all([
    import("../../../../../lab/late/cases.ts"),
    import("../../../../../lab/late/volume-cases.ts"),
  ])
  const names = CASES.map(([name]) => name).filter((name) => part !== "park" || name !== FROM_FILE)
  const all = names
    .map((name) => inPage(part, "cases", name))
    .concat(VOLUME_CASES.map(([name]) => inPage(part, "volumes", name)))
  if (part === "opfs")
    all.push({
      name: `${part}: a save with a mount in it`,
      work: (page) => saveWithMount(page, way),
    })
  all.push({ name: `${part}: Workers end meanwhile`, work: (page) => storm(run, page, way) })
  const chosen = run.choose(all)
  if (chosen.length === 0) return
  const page = await KernelPage.open(run, { site: Site.Late })
  await page.boot(way)
  for (const { name, work } of chosen) await page.test(name, () => work(page), LIMIT_MS)
}
/** What a mount hid is there after the page was loaded anew, and what was in the mounted one is not. */
async function saveWithMount(page: KernelPage, way: BootOptions): Promise<string | undefined> {
  await page.sh("mkdir -p /work/saved/m; echo old >/work/saved/m/a")
  await page.call("mount", "/work/saved/m")
  await page.sh("echo new >/work/saved/m/b; echo two >/work/saved/c; late save /work/saved/c")
  await page.again(way)
  const { out } = await page.sh("cd /work/saved; ls m; cat m/a c; ls /dev/null; rm -rf /work/saved")
  return out === "a\nold\ntwo\n/dev/null\n" ? undefined : `got ${JSON.stringify(out)}`
}
async function storm(run: TestRun, page: KernelPage, way: BootOptions): Promise<string> {
  await page.again({ ...MANY, ...way, ...(way === WAYS.usual && { restMs: 1e6 }) })
  const result = await page.call<{ failures: readonly string[] }>("storm", STORM_SECONDS)
  run.log(JSON.stringify(result))
  return result.failures.join("\n")
}
const suite: Suite = {
  about: "Files that come when a program asks for them, and mounted volumes",
  engines: BROWSERS,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.Late,
  guests: () => kernelGuests(...USUAL, "late"),
  run: late,
}
export default suite
