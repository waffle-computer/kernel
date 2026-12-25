/** Programs with threads, and the released `git` and `rg`. */
import { GIT_CASES } from "../../../../../lab/threads/git-cases.ts"
import { SHORT_TURNS, THREAD_CASES } from "../../../../../lab/threads/thread-cases.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { PAGES, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { named, runInPage } from "./script-cases.ts"

const WAYS: Readonly<Record<string, BootOptions>> = {
  /** One Worker to begin with, so every thread but the first waits for a new one, or takes turns, which are short. */
  one: { workers: 1, host: SHORT_TURNS },
  /** What a page gets that asks for nothing: others come when they are wanted, and end soon. */
  usual: { restMs: 200 },
  busy: { workers: 6, warm: 4 },
  opfs: { workers: 6, warm: 4, volume: "threads" },
}
const FIRST = "first"
const HANG_MS = 30_000

/** Safari sets aside all that a shared memory may ever grow to, so a page must not make one that nobody uses. */
async function usesFirstMemory(run: TestRun): Promise<void> {
  const name = `${FIRST}: a page's first program with threads runs in the memory that the page has made for it`
  if (run.choose([{ name }]).length === 0) return
  const page = await KernelPage.open(run)
  await page.boot(WAYS.one)
  await page.test(
    name,
    async () => {
      const { status } = await page.sh("threads join")
      const { length } = await page.call<readonly number[]>("sharedMemories")
      return status === 0 && length === 1
        ? undefined
        : `status ${status}, ${length} shared memories`
    },
    HANG_MS,
  )
}

const BROKEN = "broken"
/** What `threads broken-call` makes. */
const BROKEN_NAME = "/broken-call"
/** The pipe is full when the call breaks down, and only then somebody reads. */
const BREAKS =
  '{ threads broken-call >&3; echo "status $?" >&2; } 3>/tmp/out 2>&1 | { sleep 0.5; tr -s x; }; cat /tmp/out; echo went on'
const BROKE = "xTypeError: a fault\nstatus 1\nwent on\n"
async function endsAtBrokenCall(page: KernelPage, way: string): Promise<string | undefined> {
  await page.again({ ...WAYS[way], host: { ...WAYS[way]?.host, breaksMaking: BROKEN_NAME } })
  const { out } = await page.sh(BREAKS)
  if (out !== BROKE) return `the shell printed ${JSON.stringify(out)}`
  const wrong = await page.call<readonly string[]>("pageAudit")
  return wrong.length === 0 ? undefined : wrong.join("\n")
}
async function breaksDown(run: TestRun): Promise<void> {
  const tests = ["one", "busy"].map((way) => ({
    way,
    name: `${BROKEN}: the call of one thread breaks down, and the others say nothing after its last words, ${way}`,
  }))
  const chosen = run.choose(tests)
  if (chosen.length === 0) return
  const page = await KernelPage.open(run)
  for (const { way, name } of chosen)
    await page.test(name, () => endsAtBrokenCall(page, way), HANG_MS)
}

const suite: Suite = {
  about: "Programs with threads, git and rg",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS).concat(FIRST, BROKEN),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL, "threads"),
  async run(run: TestRun): Promise<void> {
    const { part } = run.plan
    if (part === FIRST) return usesFirstMemory(run)
    if (part === BROKEN) return breaksDown(run)
    await runInPage(run, named(part, { git: GIT_CASES, threads: THREAD_CASES }), async () => {
      const page = await KernelPage.open(run)
      await page.boot(WAYS[part])
      return page
    })
  },
}
export default suite
