/** Workers that end at random moments while shells work, and then the one that has the disk. */
import type { SlotCounts } from "../../../kernel/worker/instances/slots.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { PAGES, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun, Work } from "../runner/test-run.ts"

const CROWDED = "crowded"
const FIVE = { workers: 5, warm: 5, volume: "kills" }
const WAYS: Readonly<Record<string, BootOptions>> = {
  busy: { ...FIVE, host: { spread: "busy" } },
  /** The page adds Workers while others are ended. */
  usual: { workers: 5, restMs: 100, volume: "kills" },
  stages: { ...FIVE, host: { spread: "stages" } },
  /** Every instance that is kept is compared with one that never ran. */
  checked: { ...FIVE, host: { spread: "stages", checked: true } },
  [CROWDED]: FIVE,
}
const STORM_SECONDS = 5
/** The share of Workers that are told before they are ended. */
const MARKS = [1, 0.3]
const STORM_LIMIT_MS = 50_000
/**
 * It empties the same files and writes them again. Chromium lets a Worker go on for two seconds after it was told to end, and by
 * then thousands of new files would fill the memory. The programs would have to leave it, and without a disk none comes back.
 */
const SYNC_FOREVER =
  "i=0; while files record r$i 1 >/dev/null; do i=$(((i+1)%64)); true >r$i; done; echo refused; files record later 1; echo more | cat"
/** What the shell prints once the disk is lost. */
const REFUSED = "refused\nopen: I/O error\nmore\nstatus 0"
const REFUSED_WITHIN_MS = 10_000
/**
 * More names than memory has room for, so those that nobody looks for leave. Only the shell itself runs from then on until
 * the disk ends. Then it needs two programs whose names only the disk could bring back.
 */
const CROWD = [
  'i=0; all=; while [ $i -lt 40 ]; do all="$all crowd/$i"; i=$((i+1)); done; mkdir -p $all',
  "for d in $all; do i=0; while [ $i -lt 150 ]; do echo >$d/$i; i=$((i+1)); done; done; echo filled",
  "while echo >crowd/again; do :; done; echo refused; files record later 1; echo more | cat",
].join("; ")
const FILLED_WITHIN_MS = 40_000
const LOOK_MS = 20

interface Storm {
  readonly failures: readonly string[]
}
async function kills(run: TestRun): Promise<void> {
  const { part } = run.plan
  let page!: KernelPage
  const storm = async (mark: number): Promise<string> => {
    const plan = { seconds: STORM_SECONDS, mark, restMs: 40, side: 2, inside: 0 }
    const result = await page.call<Storm>("storm", plan)
    run.log(JSON.stringify(result))
    return result.failures.join("\n")
  }
  const storms = MARKS.map((mark) => ({
    name: `${part}: Workers end, ${mark * 100}% of them after they were told`,
    work: () => storm(mark),
  }))
  const all: { name: string; work: Work }[] = part === CROWDED ? [] : storms
  if (part === "checked")
    all.push({
      name: `${part}: programs whose memory was kept are like new`,
      work: () => likeNew(page),
    })
  const end = part === CROWDED ? crowdLosesDisk : diskEnds
  all.push({ name: `${part}: the disk's Worker ends`, work: () => end(page) })
  const chosen = run.choose(all)
  if (chosen.length === 0) return
  page = await KernelPage.open(run)
  await page.boot(WAYS[part])
  for (const { name, work } of chosen) await page.test(name, work, STORM_LIMIT_MS)
}
async function likeNew(page: KernelPage): Promise<string> {
  const { wrong, checked } = await page.call<SlotCounts>("leftovers")
  return checked === 0 ? "none were compared" : wrong.join("\n")
}
/** Whoever waits for the disk must be told, and so must whoever creates a file later. The shell goes on. */
async function diskEnds(page: KernelPage): Promise<string | undefined> {
  await page.call("begin", SYNC_FOREVER)
  return goesOnWithoutDisk(page)
}
async function crowdLosesDisk(page: KernelPage): Promise<string | undefined> {
  await page.call("begin", CROWD)
  if (!(await prints(page, "filled", FILLED_WITHIN_MS))) return seen(page)
  return goesOnWithoutDisk(page)
}
async function goesOnWithoutDisk(page: KernelPage): Promise<string | undefined> {
  await Bun.sleep(300)
  await page.call("killDisk")
  return (await prints(page, REFUSED, REFUSED_WITHIN_MS)) ? undefined : seen(page)
}
async function prints(page: KernelPage, text: string, limitMs: number): Promise<boolean> {
  const end = performance.now() + limitMs
  while (performance.now() < end) {
    if ((await page.call<string>("printed")).includes(text)) return true
    await Bun.sleep(LOOK_MS)
  }
  return false
}
async function seen(page: KernelPage): Promise<string> {
  const text = await page.call<string>("printed")
  return `the shell printed ${JSON.stringify(text)}\n${await page.describeAll()}`
}
const suite: Suite = {
  about: "Workers that end at any moment, and the disk's Worker",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS),
  limitMs: 4 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL),
  run: kills,
}
export default suite
