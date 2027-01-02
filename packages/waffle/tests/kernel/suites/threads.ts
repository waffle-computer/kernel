/** Programs with threads, and the released `git` and `rg`. */
import { GIT_CASES } from "../../../../../lab/threads/git-cases.ts"
import { SHORT_TURNS, THREAD_CASES } from "../../../../../lab/threads/thread-cases.ts"
import { untilObserved } from "../../../testing/page-wait.ts"
import { kernelGuests, USUAL } from "../runner/kernel-guests.ts"
import { type BootOptions, KernelPage } from "../runner/kernel-page.ts"
import { When } from "../runner/names.ts"
import { Site } from "../runner/sites.ts"
import { PAGES, MINUTE_MS, ONLY_NEW, type Suite } from "../runner/suite.ts"
import type { TestRun } from "../runner/test-run.ts"
import { execPrograms, execWindows, EXEC_OUTPUT } from "../worker/exec-window.ts"
import { named, runInPage } from "./script-cases.ts"

const WAYS: Readonly<Record<string, BootOptions>> = {
  /** One Worker to begin with, so every thread but the first waits for a new one, or takes turns, which are short. */
  one: { workers: 1, host: SHORT_TURNS },
  /** What a page gets that asks for nothing: others come when they are wanted, and end soon. */
  usual: { restMs: 200 },
  busy: { workers: 6, warm: 4 },
  opfs: { workers: 6, warm: 4, volume: "threads" },
}
const EXEC = "exec"
const FIRST = "first"
const HANG_MS = 30_000
const HEARD_MS = 10_000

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
      const memories = () => page.call<readonly number[]>("sharedMemories")
      // The page hears of a memory by a message, which can come after the end of the program.
      await untilObserved(async () => (await memories()).length > 0, "a shared memory", HEARD_MS)
      const { length } = await memories()
      return status === 0 && length === 1
        ? undefined
        : `status ${status}, ${length} shared memories`
    },
    HANG_MS,
  )
}

async function replacing(run: TestRun): Promise<void> {
  const chosen = run.choose(execWindows)
  if (!chosen.length) return
  const page = await KernelPage.open(run)
  await page.boot({ workers: 1, warm: 1, host: { spread: "none", checked: true } })
  for (const [file, bytes] of Object.entries(execPrograms("/work")))
    await page.call("put", "/work/" + file, Array.from(bytes), 0o755)
  for (const { name, script } of chosen)
    await page.test(
      name,
      async () => {
        const { out, err, status } = await page.sh(script)
        if (out !== EXEC_OUTPUT || err || status) return JSON.stringify({ out, err, status })
      },
      HANG_MS,
    )
}

const suite: Suite = {
  about: "Programs with threads, git and rg",
  engines: PAGES,
  kernels: ONLY_NEW,
  usesNewLibrary: true,
  parts: Object.keys(WAYS).concat(FIRST, EXEC),
  limitMs: 5 * MINUTE_MS,
  when: When.Change,
  site: () => Site.New,
  guests: () => kernelGuests(...USUAL, "threads"),
  async run(run: TestRun): Promise<void> {
    const { part } = run.plan
    if (part === EXEC) return replacing(run)
    if (part === FIRST) return usesFirstMemory(run)
    await runInPage(run, named(part, { git: GIT_CASES, threads: THREAD_CASES }), async () => {
      const page = await KernelPage.open(run)
      await page.boot(WAYS[part])
      return page
    })
  },
}
export default suite
