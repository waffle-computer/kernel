/** A program behind a lane starts others that nobody has compiled. The Worker that answers it has to do that meanwhile. */
import { KernelPage } from "../runner/kernel-page.ts"
import { Site } from "../runner/sites.ts"
import type { TestRun } from "../runner/test-run.ts"

/** It starts a program with `posix_spawn`, and prints how that ends. */
const STARTER = "late"
/** The others are checked in another Worker first. This one is only hashed, and that has to last longer than its Worker looks around before it sleeps. */
const HASHED_BYTES = 4 * 1024 * 1024
const LIMIT_MS = 20_000
/** Something else can wake a Worker that has fallen asleep, after ten seconds. So many such starts take longer than a case may. */
const STARTS = 3
/** Until the new files are saved, which wakes that Worker too. */
const SETTLE = "sync; sleep 1"

/** Makes the program at `path`, which ends with this status. */
type Prepare = (page: KernelPage, path: string, status: number) => Promise<unknown>
const PROGRAMS: Readonly<Record<string, Prepare>> = {
  "one that another program has written": async (page, path, status) => {
    await page.call("ending", `${path}.first`, status)
    return page.sh(`cp ${path}.first ${path}`)
  },
  "one that the page has written": (page, path, status) => page.call("ending", path, status),
  "one that the page vouches for": (page, path, status) =>
    page.call("ending", path, status, { size: HASHED_BYTES, receipt: true }),
  "one that a script names": async (page, path, status) => {
    await page.call("ending", `${path}.runs`, status)
    const script = new TextEncoder().encode(`#!${path}.runs\n`)
    return page.call("put", path, Array.from(script), 0o755)
  },
}

export async function startStrangers(run: TestRun): Promise<void> {
  let page!: KernelPage
  const cases = Object.entries(PROGRAMS).map(([what, prepare], i) => ({
    name: `strangers: ${what}`,
    async work(): Promise<string | undefined> {
      const statuses = Array.from({ length: STARTS }, (_, n) => i * STARTS + n + 1)
      const names = statuses.map((status) => `stranger-${status}`)
      for (const [n, name] of names.entries()) await prepare(page, `/work/${name}`, statuses[n]!)
      const starts = names.map((name) => `${STARTER} spawn ./${name} ${name}.once in`)
      const { out, err } = await page.sh(["echo > in", SETTLE].concat(starts).join("; "))
      const right = statuses.map((status) => `ended ${status}\n`).join("")
      return out === right ? undefined : `it prints ${JSON.stringify(out)} ${err}`
    },
  }))
  const chosen = run.choose(cases)
  if (chosen.length === 0) return
  page = await KernelPage.open(run, { site: Site.Late })
  await page.boot({ workers: 3, warm: 2, runners: 2, host: { lanes: [STARTER] } })
  for (const { name, work } of chosen) await page.test(name, work, LIMIT_MS)
}
