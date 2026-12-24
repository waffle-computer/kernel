/** A program behind a lane starts others that nobody has compiled. The Worker that answers it has to do that meanwhile. */
import { ending } from "../apps/lane-programs.ts"
import { KernelPage } from "../runner/kernel-page.ts"
import { Site } from "../runner/sites.ts"
import type { TestRun } from "../runner/test-run.ts"

/** It starts a program with `posix_spawn`, and prints how that ends. */
const STARTER = "late"
/** Larger ones are checked in another Worker, and small ones are often through before anybody could sleep. */
const LARGE = 300 * 1024
const LIMIT_MS = 20_000

/** Makes the program `NAME` of a case, which ends with this status. */
type Prepare = (page: KernelPage, name: string, status: number) => Promise<unknown>
const putAt = (page: KernelPage, path: string, bytes: Uint8Array): Promise<unknown> =>
  page.call("put", path, Array.from(bytes), 0o755)
const copied =
  (padding: number): Prepare =>
  async (page, name, status) => {
    await putAt(page, `/work/${name}.first`, ending(status, padding))
    return page.sh(`cp ${name}.first ${name}`)
  }
/** The first one also loads what checks a program that nobody vouches for. */
const PROGRAMS: Readonly<Record<string, Prepare>> = {
  "one that another program has written": copied(0),
  "a large one": copied(LARGE),
  "one that the page has written": (page, name, status) =>
    putAt(page, `/work/${name}`, ending(status, LARGE)),
  "one that the page vouches for": async (page, name, status) => {
    const bytes = ending(status, LARGE)
    await page.call("vouch", Array.from(bytes))
    return putAt(page, `/work/${name}`, bytes)
  },
  "one that a script names": async (page, name, status) => {
    await putAt(page, `/work/${name}.runs`, ending(status, LARGE))
    return putAt(page, `/work/${name}`, new TextEncoder().encode(`#!/work/${name}.runs\n`))
  },
}

export async function startStrangers(run: TestRun): Promise<void> {
  let page!: KernelPage
  const cases = Object.entries(PROGRAMS).map(([what, prepare], i) => ({
    name: `strangers: ${what}`,
    async work(): Promise<string | undefined> {
      const [name, status] = [`stranger-${i}`, i + 1]
      await prepare(page, name, status)
      const { out, err } = await page.sh(`echo > in; ${STARTER} spawn ./${name} ${name}.once in`)
      return out === `ended ${status}\n` ? undefined : `it prints ${JSON.stringify(out)} ${err}`
    },
  }))
  const chosen = run.choose(cases)
  if (chosen.length === 0) return
  page = await KernelPage.open(run, { site: Site.Late })
  await page.boot({ workers: 3, warm: 2, runners: 2, host: { lanes: [STARTER] } })
  for (const { name, work } of chosen) await page.test(name, work, LIMIT_MS)
}
